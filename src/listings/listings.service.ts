import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { AdminQueueNotificationsService } from '../admin-queue-notifications/admin-queue-notifications.service';
import { AdminQueueKey } from '../admin-queue-notifications/admin-queue.registry';
import { codedErrorBody } from '../common/coded-error';
import { isUniqueViolation } from '../common/db-errors';
import { refuseSelfReview } from '../common/refuse-self-review';
import { LISTING_ERROR_CODE } from './listings.constants';
import { storageKeyFromImageUrl } from '../common/image-url';
import {
  LISTING_CITY,
  resolveListingLocation,
  resolveListingTimezone,
} from './listing-city';
import {
  ListingAttributeFieldName,
  ListingAttributeFields,
  resolveListingAttributeFields,
} from './listing-attribute-rules';
import { ListingOwnedBy, normalizeListingOwnedBy } from './listing-owned-by';
import {
  Brackets,
  DataSource,
  EntityManager,
  In,
  IsNull,
  MoreThan,
  Not,
  Repository,
  SelectQueryBuilder,
} from 'typeorm';
import { escapeLikeTerm } from '../common/like-escape';
import {
  foldedHaystack,
  foldedSearchTerm,
  foldSearchText,
  LISTING_NAME_SEARCH_COLUMNS,
} from '../search/search-text';
import { MemberLookup, toMemberRef } from '../common/member-ref';
import { actorFromLookup, presentActorIds } from '../common/nullable-actor';
import { MediaCropService } from '../media-crops/media-crops.service';
import { MessagingService } from '../messaging/messaging.service';
import { StorageService } from '../storage/storage.service';
import { assertNoForeignUploadIntroduced } from '../storage/assert-no-foreign-upload';
import { assertPublicPhotoKey } from '../storage/assert-public-photo-key';
import {
  SlotPhotoKind,
  planSlotPhotoAdoption,
} from '../storage/slot-photo-adoption';
import { SlotPhotoKeysService } from '../storage/slot-photo-keys.service';
import { NotificationType } from '../notifications/entities/notification.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { ReportsService } from '../reports/reports.service';
import { ReportDTO } from '../reports/report-response';
import { ReportSubjectType } from '../reports/entities/report.entity';
import { ReviewReplyNotifier } from '../submissions/review-reply-notifier.service';
import { ListingCoManagersService } from './listing-co-managers.service';
import {
  isPubliclyLinkableListing,
  PUBLIC_LINK_COLUMNS,
  PublicLinkFields,
  takenDownListingSlugs,
} from './listing-public-link';
import { ContentModerationService } from '../content-moderation/content-moderation.service';
import {
  assertNoOwnerPersonalListingFields,
  ManagedListingDTO,
  toManagedListingDTO,
} from './listing-owner-personal-fields';
import { BulkListingResultDTO } from './dto/bulk-listing.dto';
import {
  DisputeListingDto,
  LISTING_DISPUTE_REASON_CODE,
} from './dto/dispute-listing.dto';
import {
  ListingHistoryDTO,
  toListingHistoryDTO,
} from './dto/listing-history.dto';
import {
  ListingModerationEventDTO,
  toListingModerationEventDTO,
} from './dto/listing-moderation-event.dto';
import {
  ListingQuestionDTO,
  toListingQuestionDTO,
} from './dto/listing-question.dto';
import {
  OwnerListingHistoryDTO,
  resolveOwnerHistoryActor,
  toOwnerListingHistoryDTO,
  toOwnerListingModerationEventDTO,
  toOwnerListingQuestionDTO,
} from './dto/owner-listing-history.dto';
import { ListingQueueSort } from './dto/list-listing-queue.query';
import {
  DEFAULT_LIST_LIMIT,
  normalizePage,
  PAGE_SIZE,
  paginate,
  Paginated,
} from '../common/pagination';
import { allocateUniqueSlug, slugify } from '../common/slug.util';
import { Profile } from '../users/entities/profile.entity';
import { AdminCreateListingDto } from './dto/admin-create-listing.dto';
import { AdminUpdateListingDto } from './dto/admin-update-listing.dto';
import { CreateListingDto, ListingDayHoursDto } from './dto/create-listing.dto';
import { UpdateOperatingStateDto } from './dto/update-operating-state.dto';
import { ReplyToReviewDto } from './dto/reply-to-review.dto';
import { UpdateListingDto } from './dto/update-listing.dto';
import { UpdateListingPhotoFramingDto } from './dto/update-listing-photo-framing.dto';
import { UpdateSafeSpaceDto } from './dto/update-safe-space.dto';
import { SafeSpaceVisitsService } from '../safe-space-vouches/safe-space-visits.service';
import {
  SAFE_SPACE_REQUIRED_INDEPENDENT_VISITS,
  SAFE_SPACE_VISIT_BAR_NOT_MET_CODE,
  SAFE_SPACE_VISIT_BAR_OVERRIDE_FORBIDDEN_CODE,
} from '../safe-space-nominations/safe-space-policy';
import {
  ListingModerationAction,
  ListingModerationEvent,
} from './entities/listing-moderation-event.entity';
import { ListingCoManager } from './entities/listing-co-manager.entity';
import { ListingQuestion } from './entities/listing-question.entity';
import { ListingReview } from './entities/listing-review.entity';
import {
  Listing,
  ListingDayHours,
  ListingHoursException,
  ListingOperatingState,
  ListingPhotoSet,
  ListingServiceOffering,
  ListingSocial,
  ListingStatus,
  ListingWitLine,
  SafeSpaceStatus,
} from './entities/listing.entity';
import { normalizeListingAccessibilityAnswers } from './listing-accessibility';
import {
  hasOnlineFulfilmentOrSessionFormat,
  normalizeListingOnlineDetails,
} from './listing-online-details';
import {
  normalizeListingShopItems,
  shopItemImageReferences,
} from './listing-shop-items';
import {
  OnlineListingFieldName,
  OnlineListingFields,
  healStoredListingColumns,
  pickOnlineListingFields,
  resolveOnlineListingCity,
  resolveOnlineListingFields,
} from './listing-online-rules';
import { normalizeListingMobileDetails } from './listing-mobile-details';
import {
  MobileListingFieldName,
  MobileListingFields,
  assertSingleListingKind,
  healStoredMobileDetails,
  pickMobileListingFields,
  resolveMobileListingFields,
} from './listing-mobile-rules';
import {
  defaultPricingModeForCats,
  healStoredListingMenu,
  normalizeListingMenu,
} from './listing-menu';
import { UpdateListingVisibilityDto } from './dto/update-listing-visibility.dto';
import { UpdateQueerOwnedVerifiedDto } from './dto/update-queer-owned-verified.dto';
import {
  listingPhotoKeys,
  isOwnerPubliclyNamed,
  ConfirmedDetailsDTO,
  ListingDTO,
  ListingGalleryPhotoView,
  ReviewDTO,
  SimilarListingDTO,
  ManagedListingItem,
  MovedToCandidateItem,
  toGalleryView,
  toListingDTO,
  toManagedListingItem,
  toMovedToCandidateItem,
  toReviewDTO,
  toSimilarListing,
} from './listing-response';
import {
  ListingGalleryPhoto,
  coverImageReferences,
  galleryFromLegacySlots,
  galleryImageReferences,
  galleryWithFramingPatch,
  galleryWithLegacySlotPatch,
  legacySlotsFromGallery,
  normalizeCoverPhoto,
  normalizeGallery,
} from './listing-photo-gallery';

// Postgres unique-violation SQLSTATE. Mirrors `CompaniesService`'s/
// `PartnersService`'s identical file-local helper (not shared/exported, kept
// consistent with that precedent).
/** Great-circle distance in metres between two lat/lng points (haversine).
 * Used by the wizard's similar-listing dedupe (`findSimilar`) to re-check the
 * bounding-box prefilter's candidates against the true ~150m radius. */
function haversineMeters(
  latitude1: number,
  longitude1: number,
  latitude2: number,
  longitude2: number,
): number {
  const EARTH_RADIUS_METERS = 6_371_000;
  const toRadians = (degrees: number): number => (degrees * Math.PI) / 180;
  const deltaLatitude = toRadians(latitude2 - latitude1);
  const deltaLongitude = toRadians(longitude2 - longitude1);
  const a =
    Math.sin(deltaLatitude / 2) ** 2 +
    Math.cos(toRadians(latitude1)) *
      Math.cos(toRadians(latitude2)) *
      Math.sin(deltaLongitude / 2) ** 2;
  return EARTH_RADIUS_METERS * 2 * Math.asin(Math.min(1, Math.sqrt(a)));
}

function normalizeSocial(input?: Partial<ListingSocial>): ListingSocial {
  return {
    instagram: input?.instagram ?? '',
    website: input?.website ?? '',
    email: input?.email ?? '',
    phone: input?.phone ?? '',
  };
}

/**
 * The ordered gallery a create/replace body asks for.
 *
 * `photoGallery` is the current shape and wins outright. A body that still
 * sends only the legacy `photos`/`alt` slot pair is converted in slot order
 * (`wide`, `d1`, `d2`, `vibe`, empty slots skipped), which is exactly the
 * mapping `AddListingPhotoGallery1794310000000` applied to existing rows, so
 * an old client and the backfill produce the same gallery from the same input.
 */
function galleryFromCreateInput(dto: {
  photoGallery?: { image: string; alt: string; caption?: string }[];
  photos?: Partial<ListingPhotoSet>;
  alt?: Partial<ListingPhotoSet>;
}): ListingGalleryPhoto[] {
  return dto.photoGallery !== undefined
    ? normalizeGallery(dto.photoGallery)
    : galleryFromLegacySlots(dto.photos, dto.alt);
}

/**
 * Fills in every key of every service offering, so the jsonb column always
 * holds the full `ListingServiceOffering` shape the response DTOs promise
 * rather than whichever subset the client happened to send. Same job
 * `normalizeSocial`/`normalizeGallery` do for their columns.
 *
 * Order is preserved exactly as sent: a price list has an order its author
 * chose, and re-sorting it (alphabetically, by price) would rearrange a menu
 * behind their back.
 */
function normalizeServices(
  input?: { name: string; price: string; note?: string }[],
): ListingServiceOffering[] {
  return (input ?? []).map((offering) => ({
    name: offering.name,
    price: offering.price,
    note: offering.note ?? '',
  }));
}

/**
 * Fills in every key of every hours exception, so the jsonb column always
 * holds the full `ListingHoursException` shape the response DTOs promise
 * rather than whichever subset the client happened to send. Same job
 * `normalizeSocial`/`normalizeGallery` do for their columns.
 *
 * Also sorts by date ascending. The stored order is what the frontend renders,
 * and an owner adding a forgotten holiday should not see it land at the bottom
 * of a list that is otherwise chronological.
 */
function normalizeHoursExceptions(
  input?: {
    date: string;
    open: boolean;
    intervals?: { from: string; to: string }[];
    note?: string;
  }[],
): ListingHoursException[] {
  return (input ?? [])
    .map((exception) => ({
      date: exception.date,
      open: exception.open,
      // A closed date carries no intervals; `@IsValidDayHours()` has already
      // rejected any other combination by the time this runs.
      intervals: exception.open ? (exception.intervals ?? []) : [],
      note: exception.note ?? '',
    }))
    .sort((first, second) => first.date.localeCompare(second.date));
}

/**
 * The submission body both create paths share.
 *
 * The member wizard sends a `CreateListingDto`. The admin authoring path
 * sends an `AdminCreateListingDto`, which omits the affirming acceptance and
 * the owner-personal fields. Every one of those is optional on this
 * shape, so an admin body satisfies it and the create machinery below reads
 * a single type. The admin path's missing fields land on their `?? ''` /
 * `?? false` defaults in `normalizeCreate`, which is exactly right: the
 * business has said nothing about any of them yet.
 */
type ListingCreateInput = Omit<CreateListingDto, 'affirmingBaselineAccepted'>;

/** What a suggestion stores in the owner's personal columns: nothing. The
 *  values match what `ListingOwnershipService.transferOwnership` leaves
 *  behind, plus the four columns that default to a member-facing choice.
 *  `visibility` is blanked to its column default here because
 *  `normalizeCreate` would otherwise store the suggester's answer, and a
 *  transfer does not reset it, so a later claimant would inherit it.
 *  `ownedBy` is blanked because a suggester cannot declare the gender or
 *  racial identity of somebody else, the owner. A function rather than a shared
 *  constant so every suggestion gets its own `ownedBy` array. */
function suggestionOwnerPersonalBlanks() {
  return {
    ownerName: '',
    ownerRole: '',
    ownerBio: '',
    rel: '',
    visibility: '',
    consentOuting: false,
    consentGuide: false,
    linkToProfile: false,
    ownedBy: [] as ListingOwnedBy[],
  };
}

/**
 * Who moderators talk to about a listing: its owner, or on a suggestion the
 * platform holds, the member who suggested it. Null on a house-authored row
 * and on a row whose members erased their accounts.
 */
function submitterIdOf(
  listing: Pick<Listing, 'ownerId' | 'suggestedByUserId'>,
): string | null {
  return listing.ownerId ?? listing.suggestedByUserId;
}

/**
 * True when `submitterIdOf` resolves to the suggester: the platform holds the
 * listing and a member suggested it. That member hears about a moderator's
 * decision through a `listing_suggestion_*` bell notification (PRD-433), whose
 * copy speaks of "the place you suggested", because the listing is not theirs.
 * An owner keeps the moderator DM.
 */
function isSubmitterTheSuggester(
  listing: Pick<Listing, 'ownerId' | 'suggestedByUserId'>,
): boolean {
  return listing.ownerId === null && listing.suggestedByUserId !== null;
}

/**
 * PRD-433. The bell notification a suggester receives when a moderator moves
 * their suggestion to each status: live, a question for them, or back to
 * review. A `Record` so a new `ListingStatus` cannot compile without one.
 */
const SUGGESTER_NOTIFICATION_FOR_STATUS: Record<
  ListingStatus,
  NotificationType
> = {
  [ListingStatus.Live]: NotificationType.ListingSuggestionLive,
  [ListingStatus.Question]: NotificationType.ListingSuggestionNeedsInfo,
  [ListingStatus.Review]: NotificationType.ListingSuggestionSentBack,
};

/** The suggestion a `listing_suggestion_*` row is about, and who gets it. */
type SuggesterNotificationTarget = {
  ref: string;
  recipientId: string;
  name: string;
  slug: string;
};

/**
 * PRD-433. The payload of a `listing_suggestion_*` row. The live row carries
 * `listingSlug` so it opens the public directory page; the other three carry
 * `listingRef` for the prefilled correction link, plus the moderator's
 * trimmed `reason` when there is one (on `listing_suggestion_needs_info`
 * from `askQuestion`, the question itself).
 */
function suggesterNotificationPayload(
  type: NotificationType,
  target: SuggesterNotificationTarget,
  reason?: string,
): Record<string, unknown> {
  if (type === NotificationType.ListingSuggestionLive) {
    return {
      source: 'listing',
      listingSlug: target.slug,
      listingName: target.name,
    };
  }
  const trimmedReason = reason?.trim();
  return {
    source: 'listing',
    listingRef: target.ref,
    listingName: target.name,
    ...(trimmedReason ? { reason: trimmedReason } : {}),
  };
}

/** Bridges `CreateListingDto`'s optional fields to `Listing`'s
 * fully-populated columns (mirrors `PartnersService.createWithUniqueSlug`'s
 * inline defaulting). */
function normalizeCreate(dto: ListingCreateInput): Omit<
  Listing,
  | 'id'
  | 'ref'
  | 'slug'
  | 'ownerId'
  // Set only by the staff create path, which stamps the admin who authored
  // the listing; the member-submission wizard never supplies it.
  | 'createdByStaffId'
  // Set only on the suggest path, by `create`.
  | 'suggestedByUserId'
  | 'status'
  | 'createdAt'
  | 'updatedAt'
  // Queer-owned verification and its provenance are an ops/moderation
  // concern, never part of the member-submission wizard — they default at the
  // DB level on create and are written only by the moderator toggle.
  | 'queerOwnedVerified'
  | 'queerOwnedVerifier'
  | 'queerOwnedReVerifiedAt'
  | 'queerOwnedBasis'
  | 'queerOwnedExpiresAt'
  // The affirming baseline is stamped server-side from the submitter's
  // acceptance (`CreateListingDto.affirmingBaselineAccepted`), never taken as
  // a client-supplied instant, so the record cannot be backdated. See
  // `ListingsService.create`.
  | 'affirmingBaselineAcceptedAt'
  // Owner pause: a listing is shown when it is created. Hiding it is a later,
  // deliberate act through `PATCH /listings/:ref/visibility`, so these default
  // at the DB level on create.
  | 'isHiddenByOwner'
  | 'ownerHiddenAt'
  // Retired columns: no longer collected from the wizard and no longer served.
  // The columns stay on the entity so existing rows keep their values, and the
  // DB default fills them on insert. See `Listing.verify` / `Listing.notify`
  // / `Listing.contactEmail`.
  | 'verify'
  | 'notify'
  | 'contactEmail'
  // Retired 2026-10-08 (`AddListingAttributes1830800000000`): no write path
  // stores them any more, so a new row keeps the column default `{}`.
  | 'tags'
  | 'goodFor'
  // Partner-space fields are an ops/moderation concern, never part of the
  // member-submission wizard — they default at the DB level on create.
  | 'isPartneredWithQueerpulse'
  | 'spaceType'
  | 'capacity'
  | 'hostNote'
  // Safe-space fields are likewise an ops/moderation concern, never part of
  // the member-submission wizard — they default at the DB level on create.
  | 'safeSpaceStatus'
  | 'safeSpaceTier'
  | 'safeSpaceVerifier'
  | 'safeSpaceReVerifiedAt'
  | 'safeSpaceSub'
  | 'safeSpacePromises'
  | 'safeSpaceVouches'
  | 'safeSpaceRemoval'
  // Operating state is the business's own report about itself, declared later
  // through `PATCH /listings/:ref/operating-state`. A brand-new submission is
  // `open` by definition (nobody lists a business in order to announce it
  // shut), so these default at the DB level on create.
  | 'operatingState'
  | 'operatingStateNote'
  | 'operatingStateSetAt'
  | 'movedToAddress'
  | 'movedToListingId'
  // Freshness is stamped by `confirmDetails()` and by a real owner edit, never
  // by the wizard: a listing is trivially "confirmed" the moment it is
  // written, so a create-time stamp would mean nothing.
  | 'detailsConfirmedAt'
> {
  const gallery = galleryFromCreateInput(dto);
  // The city and the timezone are the backend's to decide (LOC-15). The wizard
  // sends neither, and `?? ''` stored an empty city on every member-created
  // listing plus an empty timezone that silently disables opening hours.
  // `resolveListingLocation` also rescues a neighbourhood name submitted in the
  // city field rather than discarding it.
  // An online-only listing stores its "Based in" city as given (trimmed,
  // possibly empty) and no neighbourhood.
  const location = dto.online
    ? { city: resolveOnlineListingCity(dto.city), hood: '' }
    : resolveListingLocation(dto);
  return {
    path: dto.path ?? '',
    name: dto.name,
    cats: dto.cats ?? [],
    hood: location.hood ?? '',
    city: location.city,
    timezone: resolveListingTimezone(dto.timezone),
    badge: dto.badge ?? '',
    evidence: dto.evidence ?? '',
    price: dto.price ?? '',
    blurb: dto.blurb ?? '',
    tagline: dto.tagline ?? '',
    whatItIs: (dto.whatItIs ?? []) as ListingWitLine[],
    // Always the COMPLETE question set: an omitted question is stored as a
    // real `unknown`, which is a different stored value from `no` and reads
    // as "we have not said" rather than as a denial.
    accessibilityAnswers: normalizeListingAccessibilityAnswers(
      dto.accessibility?.answers,
    ),
    accessibilityNote: dto.accessibility?.note ?? '',
    services: normalizeServices(dto.services),
    menu: normalizeListingMenu(dto.menu),
    // An online-only listing offers Services or Shop and hides the menu, so
    // its default is `services` whatever its categories.
    pricingMode:
      dto.pricingMode ??
      (dto.online ? 'services' : defaultPricingModeForCats(dto.cats ?? [])),
    langs: dto.langs ?? [],
    // The attribute fields as sent. `resolveCreateKindFields` runs the
    // attribute rules over them before anything is stored.
    attributes: dto.attributes ?? [],
    highlights: dto.highlights ?? [],
    entryMode: dto.entryMode ?? null,
    coverPolicy: dto.coverPolicy ?? null,
    coverFreeBefore: dto.coverFreeBefore ?? null,
    payments: dto.payments ?? [],
    issuesNifInvoices: dto.issuesNifInvoices ?? null,
    inclusionPractices: dto.inclusionPractices ?? [],
    saferSpacePolicyUrl: dto.saferSpacePolicyUrl ?? null,
    langsOther: (dto.langsOther ?? '').trim(),
    // An online-only listing carries no location, whatever the client sent.
    online: dto.online ?? false,
    // Stored false for an online-only listing, which sells online by
    // definition. `resolveOnlineListingFields` applies the rest of the rules.
    hasOnlineShop: dto.online ? false : (dto.hasOnlineShop ?? false),
    // The acceptance stamp is server-set, so whatever a body carries is dropped.
    onlineDetails: normalizeListingOnlineDetails({
      ...dto.onlineDetails,
      adultTermsAcceptedAt: null,
    }),
    shopItems: normalizeListingShopItems(dto.shopItems),
    // The mobile write rules (`resolveCreateKindFields`) decide what is
    // stored; these are the plain values the row starts from.
    mobile: dto.mobile === true,
    mobileDetails: normalizeListingMobileDetails(dto.mobileDetails),
    address: dto.online ? '' : (dto.address ?? ''),
    geocoded: dto.online ? false : (dto.geocoded ?? false),
    latitude: dto.online ? null : (dto.latitude ?? null),
    longitude: dto.online ? null : (dto.longitude ?? null),
    hours: (dto.hours ?? {}) as Record<string, ListingDayHours>,
    hoursNote: dto.hoursNote ?? '',
    hoursExceptions: normalizeHoursExceptions(dto.hoursExceptions),
    social: normalizeSocial(dto.social),
    photoGallery: gallery,
    coverPhoto: normalizeCoverPhoto(dto.coverPhoto),
    // The legacy `photos`/`alt` columns are a DERIVED mirror of the first four
    // gallery entries, rewritten from the gallery on every write and never
    // authored directly. See `AddListingPhotoGallery1794310000000` for why
    // they were kept rather than dropped.
    ...legacySlotsFromGallery(gallery),
    rel: dto.rel ?? '',
    ownerName: dto.ownerName ?? '',
    ownerRole: dto.ownerRole ?? '',
    ownerBio: dto.ownerBio ?? '',
    visibility: dto.visibility ?? '',
    linkToProfile: dto.linkToProfile ?? false,
    consentOuting: dto.consentOuting ?? false,
    consentGuide: dto.consentGuide ?? false,
    // Known values only, each once, in canonical order. The admin body has no
    // such field, so a staff-authored listing lands on `[]` here, and the
    // suggest path blanks it (`suggestionOwnerPersonalBlanks`).
    ownedBy: normalizeListingOwnedBy(dto.ownedBy),
  };
}

/** Applies only the fields present on a PATCH body, leaving everything else
 * untouched (mirrors `CompaniesService.update`'s conditional-spread idiom).
 * `social` merges per-subfield rather than replacing the whole nested object
 * outright, so a caller patching just `social.phone` doesn't blank out
 * `social.email`. The legacy `photos`/`alt` slot pair keeps that same
 * per-subfield merge semantics, applied through the ordered gallery (see
 * `nextGallery` below). */
function applyUpdate(listing: Listing, dto: UpdateListingDto): void {
  // The photos this PATCH leaves the listing with, or `null` when it says
  // nothing about photos at all.
  //
  // `photoGallery` is an ordered list the owner arranged, so it is replaced
  // wholesale, never merged: a partial merge of an ordered list has no meaning
  // and would strand a photo they meant to delete. Same reasoning as
  // `services` and `hoursExceptions`.
  //
  // A body that still sends the legacy `photos`/`alt` slots is applied
  // POSITIONALLY to the first four gallery entries, so an old client patching
  // one slot cannot delete a fifth photo or a caption it has no way to send
  // (see `galleryWithLegacySlotPatch`). A body carrying both shapes: the
  // gallery wins, matching `galleryFromCreateInput`.
  //
  // Framing rides along by image on both shapes, so a photo that stays keeps
  // the position a manager gave it.
  const currentGallery = listing.photoGallery ?? [];
  const nextGallery: ListingGalleryPhoto[] | null =
    dto.photoGallery !== undefined
      ? normalizeGallery(dto.photoGallery, currentGallery)
      : dto.photos !== undefined || dto.alt !== undefined
        ? galleryWithLegacySlotPatch(currentGallery, dto.photos, dto.alt)
        : null;

  Object.assign(listing, {
    // `path` is fixed at creation. It records how the listing came in (a
    // claim, or a suggestion the platform holds), which the claim and
    // enquiry rules read, so a PATCH that still carries it leaves it alone.
    ...(dto.name !== undefined ? { name: dto.name } : {}),
    ...(dto.cats !== undefined ? { cats: dto.cats } : {}),
    // An online-only listing (as this PATCH leaves it) keeps the city its
    // owner gave as "Based in", trimmed and possibly empty; its neighbourhood
    // is blanked afterwards by `resolveOnlineListingFields`. A place follows
    // LOC-15: the one city, and a neighbourhood sent in the city field moves
    // to `hood`. An online listing turning into a place with no city or
    // neighbourhood in the body gets the one city too, so its old "Based in"
    // never reads as a place's city.
    ...((dto.online ?? listing.online)
      ? dto.city !== undefined
        ? { city: resolveOnlineListingCity(dto.city) }
        : {}
      : dto.hood !== undefined || dto.city !== undefined
        ? (() => {
            const location = resolveListingLocation(dto);
            return {
              city: location.city,
              ...(location.hood !== undefined ? { hood: location.hood } : {}),
            };
          })()
        : listing.online
          ? { city: LISTING_CITY }
          : {}),
    ...(dto.timezone !== undefined
      ? { timezone: resolveListingTimezone(dto.timezone) }
      : {}),
    ...(dto.badge !== undefined ? { badge: dto.badge } : {}),
    ...(dto.evidence !== undefined ? { evidence: dto.evidence } : {}),
    ...(dto.price !== undefined ? { price: dto.price } : {}),
    ...(dto.blurb !== undefined ? { blurb: dto.blurb } : {}),
    ...(dto.tagline !== undefined ? { tagline: dto.tagline } : {}),
    ...(dto.whatItIs !== undefined
      ? { whatItIs: dto.whatItIs as ListingWitLine[] }
      : {}),
    // The attribute fields as sent, each replacing the stored value; `null`
    // clears a single answer. `applyListingEdit` runs the attribute rules on
    // the merged row before anything is saved. A body may still carry the
    // retired `tags` and `goodFor`; nothing writes them.
    ...(dto.attributes !== undefined ? { attributes: dto.attributes } : {}),
    ...(dto.highlights !== undefined ? { highlights: dto.highlights } : {}),
    ...(dto.entryMode !== undefined ? { entryMode: dto.entryMode } : {}),
    ...(dto.coverPolicy !== undefined ? { coverPolicy: dto.coverPolicy } : {}),
    ...(dto.coverFreeBefore !== undefined
      ? { coverFreeBefore: dto.coverFreeBefore }
      : {}),
    ...(dto.payments !== undefined ? { payments: dto.payments } : {}),
    ...(dto.issuesNifInvoices !== undefined
      ? { issuesNifInvoices: dto.issuesNifInvoices }
      : {}),
    ...(dto.inclusionPractices !== undefined
      ? { inclusionPractices: dto.inclusionPractices }
      : {}),
    ...(dto.saferSpacePolicyUrl !== undefined
      ? { saferSpacePolicyUrl: dto.saferSpacePolicyUrl }
      : {}),
    // Answers MERGE per question (the `social` idiom), so an owner correcting
    // one answer does not blank the other five back to `unknown`. The result
    // is re-normalized, so the stored map stays complete and every value stays
    // one of the three real answers. The note is a single value and replaces.
    ...(dto.accessibility?.answers !== undefined
      ? {
          accessibilityAnswers: normalizeListingAccessibilityAnswers({
            ...normalizeListingAccessibilityAnswers(
              listing.accessibilityAnswers,
            ),
            ...dto.accessibility.answers,
          }),
        }
      : {}),
    ...(dto.accessibility?.note !== undefined
      ? { accessibilityNote: dto.accessibility.note }
      : {}),
    // Replaced wholesale, never merged: this is an ordered list the owner
    // arranged, so a partial merge has no meaning and would strand a service
    // they meant to delete. Same reasoning as `hoursExceptions`.
    ...(dto.services !== undefined
      ? { services: normalizeServices(dto.services) }
      : {}),
    // Replaced wholesale, the same reasoning as `services`. The stored menu
    // lets a legacy free-text price pass when the client resends it as is.
    ...(dto.menu !== undefined
      ? { menu: normalizeListingMenu(dto.menu, listing.menu) }
      : {}),
    ...(dto.pricingMode !== undefined ? { pricingMode: dto.pricingMode } : {}),
    ...(dto.langs !== undefined ? { langs: dto.langs } : {}),
    // A `null` the validator lets through stores the column default `''`.
    ...(dto.langsOther !== undefined
      ? { langsOther: (dto.langsOther ?? '').trim() }
      : {}),
    ...(dto.online !== undefined ? { online: dto.online } : {}),
    ...(dto.hasOnlineShop !== undefined
      ? { hasOnlineShop: dto.hasOnlineShop }
      : {}),
    // Replaced wholesale, like `menu`. The 18+ acceptance stamp is the
    // server's record, so it carries over from the stored value whatever the
    // body says (`resolveOnlineListingFields` enforces the same from the
    // healed row in `applyListingEdit`).
    ...(dto.onlineDetails !== undefined
      ? {
          onlineDetails: normalizeListingOnlineDetails({
            ...dto.onlineDetails,
            adultTermsAcceptedAt: normalizeListingOnlineDetails(
              listing.onlineDetails,
            ).adultTermsAcceptedAt,
          }),
        }
      : {}),
    // Replaced wholesale: an ordered list the owner arranged, like `services`.
    ...(dto.shopItems !== undefined
      ? { shopItems: normalizeListingShopItems(dto.shopItems) }
      : {}),
    ...(dto.mobile !== undefined ? { mobile: dto.mobile } : {}),
    // Replaced wholesale, like `onlineDetails`. Stored here as sent; the
    // mobile write rules check the names and normalise it in
    // `applyListingEdit`.
    ...(dto.mobileDetails !== undefined
      ? { mobileDetails: dto.mobileDetails }
      : {}),
    ...(dto.address !== undefined ? { address: dto.address } : {}),
    ...(dto.geocoded !== undefined ? { geocoded: dto.geocoded } : {}),
    // Persist a moved/cleared pin: applied when present (incl. explicit null to
    // clear), left untouched when the PATCH omits them.
    ...(dto.latitude !== undefined ? { latitude: dto.latitude } : {}),
    ...(dto.longitude !== undefined ? { longitude: dto.longitude } : {}),
    ...(dto.hours !== undefined
      ? { hours: dto.hours as Record<string, ListingDayHours> }
      : {}),
    ...(dto.hoursNote !== undefined ? { hoursNote: dto.hoursNote } : {}),
    // Replaced wholesale, never merged: the exceptions are an ordered list of
    // dates, so a partial merge has no meaning and would strand a date the
    // owner meant to delete.
    ...(dto.hoursExceptions !== undefined
      ? { hoursExceptions: normalizeHoursExceptions(dto.hoursExceptions) }
      : {}),
    ...(dto.social !== undefined
      ? { social: { ...listing.social, ...dto.social } }
      : {}),
    // The legacy `photos`/`alt` columns are rewritten from the gallery rather
    // than from the body: they are a derived mirror, never a second source of
    // truth (see `AddListingPhotoGallery1794310000000`).
    ...(nextGallery !== null
      ? { photoGallery: nextGallery, ...legacySlotsFromGallery(nextGallery) }
      : {}),
    // The cover is one value: replaced when the body names it, untouched when
    // it does not. `null` or an empty image clears it.
    ...(dto.coverPhoto !== undefined
      ? { coverPhoto: normalizeCoverPhoto(dto.coverPhoto) }
      : {}),
    ...(dto.rel !== undefined ? { rel: dto.rel } : {}),
    ...(dto.ownerName !== undefined ? { ownerName: dto.ownerName } : {}),
    ...(dto.ownerRole !== undefined ? { ownerRole: dto.ownerRole } : {}),
    ...(dto.ownerBio !== undefined ? { ownerBio: dto.ownerBio } : {}),
    ...(dto.visibility !== undefined ? { visibility: dto.visibility } : {}),
    ...(dto.linkToProfile !== undefined
      ? { linkToProfile: dto.linkToProfile }
      : {}),
    ...(dto.consentOuting !== undefined
      ? { consentOuting: dto.consentOuting }
      : {}),
    ...(dto.consentGuide !== undefined
      ? { consentGuide: dto.consentGuide }
      : {}),
    // Replaced wholesale: the owner sends the whole set they want shown.
    ...(dto.ownedBy !== undefined
      ? { ownedBy: normalizeListingOwnedBy(dto.ownedBy) }
      : {}),
  });
}

/**
 * How long a queer-owned confirmation stands before it needs re-making.
 *
 * Two years is long enough that re-confirming is not busywork for the
 * moderation team, and short enough that a business which quietly changed
 * hands stops carrying a badge granted to its previous owners. The badge does
 * not vanish at the deadline: it stops reading as verified while the record of
 * who granted it, and when, stays intact for whoever picks the re-check up.
 */
export const QUEER_OWNED_VERIFICATION_VALIDITY_MONTHS = 24;

/**
 * The verifier recorded when a grant cannot be traced to a named moderator
 * (their profile no longer resolves). Still an honest answer — the moderation
 * team did confirm it — and still better than an empty column, which is what
 * made the badge uninspectable in the first place.
 */
export const DEFAULT_QUEER_OWNED_VERIFIER = 'QueerPulse moderation';

/** Today as a `YYYY-MM-DD` string, matching the `date` columns' wire form. */
function isoDateToday(): string {
  return new Date().toISOString().slice(0, 10);
}

/**
 * `YYYY-MM-DD` plus a whole number of months, in UTC.
 *
 * `Date.UTC` rolls a short month over (31 January plus one month becomes
 * 2 or 3 March), which is the right behaviour for a re-confirmation deadline:
 * the exact day matters far less than not silently landing the badge on a date
 * that does not exist.
 */
function addMonthsToIsoDate(isoDate: string, months: number): string {
  const [year, month, day] = isoDate.split('-').map(Number);
  return new Date(Date.UTC(year!, month! - 1 + months, day))
    .toISOString()
    .slice(0, 10);
}

/**
 * Wipes the queer-owned provenance columns back to their entity defaults.
 * Used when a moderator WITHDRAWS the badge, and when an owner edit changes
 * the identity the badge was granted against. Never used for expiry: an
 * expired badge keeps its record on purpose.
 */
function clearQueerOwnedProvenance(listing: Listing): void {
  listing.queerOwnedVerifier = '';
  listing.queerOwnedReVerifiedAt = null;
  listing.queerOwnedBasis = '';
  listing.queerOwnedExpiresAt = null;
}

/**
 * The fields that restate WHO the business is: its name, the queer-owned /
 * friendly badge, and the self-reported ownership link. A moderator's
 * independent `queerOwnedVerified` confirmation was made against one specific
 * name, badge and ownership claim, so once any of the three changes that
 * confirmation is about a listing which no longer presents itself the same
 * way. `update()` drops the badge and a moderator re-confirms it.
 *
 * Clearing that badge is the ONLY consequence of an owner edit. It never
 * changes `listing.status`: once a listing has been approved it stays live
 * through its owner's edits, because pulling a business out of the public
 * directory every time it corrects its own phone number costs the directory
 * more than a badge waiting on a re-confirmation does.
 */
const IDENTITY_LISTING_FIELDS = [
  'name',
  'badge',
  'linkToProfile',
] as const satisfies readonly (keyof Listing)[];

/**
 * Every field an owner PATCH can reach, mapped to the plain-language name the
 * moderation audit trail uses for it: `update()` writes an `owner_edited`
 * event that names what moved, so a moderator reading
 * `GET /listings/admin/:ref/history` can see what an owner changed on a live
 * listing without diffing rows by hand.
 *
 * `latitude` and `longitude` deliberately share one label, because a moved pin
 * reads as a single edit whichever half of the pair the PATCH carried.
 */
const OWNER_EDITABLE_FIELD_LABELS: Partial<Record<keyof Listing, string>> = {
  path: 'the submission path',
  name: 'the business name',
  cats: 'the categories',
  hood: 'the neighbourhood',
  city: 'the city',
  timezone: 'the timezone',
  badge: 'the queer-owned or friendly badge',
  evidence: 'the evidence behind the badge',
  price: 'the price range',
  blurb: 'the one-line blurb',
  tagline: 'the tagline',
  whatItIs: 'the description',
  // Retired 2026-10-08 and never written by `applyUpdate` since; kept because
  // stored history rows from past edits still name them.
  tags: 'the tags',
  goodFor: 'the "good for" tags',
  attributes: 'the details and amenities',
  highlights: 'the highlights on the card',
  entryMode: 'how people get in',
  coverPolicy: 'the entry charge',
  coverFreeBefore: 'the free entry time',
  payments: 'the ways to pay',
  issuesNifInvoices: 'whether it issues invoices with a NIF',
  inclusionPractices: 'the inclusion practices',
  saferSpacePolicyUrl: 'the safer-space policy link',
  accessibilityAnswers: 'the accessibility answers',
  accessibilityNote: 'the accessibility note',
  services: 'the services and prices',
  menu: 'the menu',
  pricingMode: 'whether the page shows services, a menu or shop items',
  langs: 'the languages spoken',
  langsOther: 'the other languages spoken',
  online: 'the online-only setting',
  hasOnlineShop: 'the "also sells online" setting',
  onlineDetails: 'the ordering and delivery details',
  shopItems: 'the shop items',
  mobile: 'the "out and about" setting',
  mobileDetails: 'where the business works',
  address: 'the address',
  geocoded: 'the geocoded flag',
  latitude: 'the map pin',
  longitude: 'the map pin',
  hours: 'the opening hours',
  hoursNote: 'the opening-hours note',
  hoursExceptions: 'the holiday and special-date hours',
  social: 'the contact and social links',
  // The gallery is the audited field. `photos`/`alt` are deliberately absent:
  // they are a derived mirror of the first four gallery entries, so auditing
  // them would report the same edit twice and would still miss a reordering, a
  // caption or a fifth photo.
  photoGallery: 'the photos',
  coverPhoto: 'the cover photo',
  rel: 'the relationship to the business',
  ownerName: 'the owner name',
  ownerRole: 'the owner role',
  ownerBio: 'the owner bio',
  visibility: 'the owner visibility preference',
  linkToProfile: 'the link to the owner profile',
  // Retired and never written by `applyUpdate`, so no new edit can change it;
  // kept because stored history rows from past edits still name this field.
  contactEmail: 'the contact email',
  consentOuting: 'the outing consent',
  consentGuide: 'the guide consent',
  ownedBy: 'who owns the business',
};

/**
 * Names a history row can carry that are no `Listing` column. They are kept
 * apart from `OWNER_EDITABLE_FIELD_LABELS` because that map doubles as the
 * column list `applyListingEdit` diffs, and a name with no column behind it
 * would make that diff read a property the row never has.
 *
 * `photoFraming` is what a photo reposition records: the save writes the
 * `photoGallery` column, but the edit a moderator should read is the photo
 * positions, which the gallery label would misreport as an added or removed
 * photo.
 */
type HistoryChangedField = keyof Listing | 'photoFraming';

const HISTORY_ONLY_FIELD_LABELS: Record<'photoFraming', string> = {
  photoFraming: 'the photo positions',
};

/**
 * `JSON.stringify` with object keys sorted recursively (arrays keep their own
 * order; only plain-object keys are reordered). `undefined` properties are
 * dropped exactly as plain `JSON.stringify` drops them: the replacer only
 * reorders keys, it never adds or removes one, so `{ a: undefined }` still
 * serializes to `'{}'` here, same as `JSON.stringify({ a: undefined })`.
 *
 * `before[field]` is read back from Postgres jsonb, which normalizes object
 * key order on the way out (shorter keys first) independent of the order the
 * application wrote them in, while `after[field]` is a freshly built JS
 * object literal in the application's own field order. A plain
 * `JSON.stringify` comparison of the two therefore found spurious
 * differences for every jsonb column (e.g. `menu`, `social`) even when
 * nothing inside it had actually changed. Sorting keys before comparing
 * removes that noise without changing what counts as a real edit.
 *
 * Deliberately not `isDeepStrictEqual`: it treats `{ a: undefined }` and `{}`
 * as different objects, which `JSON.stringify` never did, so swapping to it
 * here would flip already-correct "nothing changed" comparisons to "changed".
 */
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, val: unknown) => {
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      const sorted: Record<string, unknown> = {};
      for (const key of Object.keys(val).sort()) {
        sorted[key] = (val as Record<string, unknown>)[key];
      }
      return sorted;
    }
    return val;
  });
}

/**
 * The given fields whose value the edit actually changed. This is what lets
 * `update()` tell a real edit from a PATCH that re-sends values already
 * stored, which must neither clear the queer-owned badge nor write an audit
 * row for nothing.
 *
 * Compared with {@link canonicalJson} rather than plain `JSON.stringify`: see
 * its doc comment for why key order alone must never register as a change.
 * `applyUpdate` replaces these nested objects rather than mutating them in
 * place, so a shallow `{ ...listing }` snapshot taken before it runs stays a
 * faithful "before" picture regardless.
 */
function changedListingFields(
  before: Listing,
  after: Listing,
  fields: readonly (keyof Listing)[],
): (keyof Listing)[] {
  return fields.filter(
    (field) => canonicalJson(before[field]) !== canonicalJson(after[field]),
  );
}

/**
 * The changed fields as the plain-language list both edit reasons quote, each
 * label once, in the order the fields changed.
 */
function summarizeEditedFields(
  changedFields: readonly HistoryChangedField[],
): string {
  const changedLabels: string[] = [];
  for (const field of changedFields) {
    const label =
      field === 'photoFraming'
        ? HISTORY_ONLY_FIELD_LABELS.photoFraming
        : OWNER_EDITABLE_FIELD_LABELS[field];
    if (label !== undefined && !changedLabels.includes(label)) {
      changedLabels.push(label);
    }
  }
  return changedLabels.length > 0
    ? changedLabels.join(', ')
    : 'other listing details';
}

/** The sentence an edit reason ends with when it cost the listing its
 *  queer-owned badge, and nothing when it did not. */
function queerOwnedBadgeClearedNote(
  wasQueerOwnedBadgeCleared: boolean,
): string {
  return wasQueerOwnedBadgeCleared
    ? ' The queer-owned verification badge was cleared by this edit, because the' +
        ' listing no longer carries the identity a moderator confirmed. A' +
        ' moderator has to confirm it again.'
    : '';
}

/**
 * The plain-language `reason` recorded on an `owner_edited` audit row: what the
 * owner changed, and whether the edit cost the listing its queer-owned badge.
 */
function describeOwnerEdit(
  changedFields: readonly HistoryChangedField[],
  wasQueerOwnedBadgeCleared: boolean,
): string {
  const changeSummary = summarizeEditedFields(changedFields);
  const badgeNote = queerOwnedBadgeClearedNote(wasQueerOwnedBadgeCleared);
  return (
    `The owner edited this live listing and changed ${changeSummary}. ` +
    'The listing stayed live: once a listing is approved it does not need ' +
    `another approval to publish.${badgeNote}`
  );
}

/**
 * The `reason` on a `staff_edited` audit row, told from the admin's side. A
 * listing the platform holds has no owner, and a staff edit can land on a
 * listing that is still in review, so the owner's sentence would misstate
 * both. The field list and the badge note are the owner's, word for word.
 */
function describeStaffEdit(
  changedFields: readonly HistoryChangedField[],
  wasQueerOwnedBadgeCleared: boolean,
): string {
  const changeSummary = summarizeEditedFields(changedFields);
  const badgeNote = queerOwnedBadgeClearedNote(wasQueerOwnedBadgeCleared);
  return (
    `An admin edited this listing and changed ${changeSummary}. ` +
    `Its status stayed as it was.${badgeNote}`
  );
}

export interface ListMyListingsQueryInput {
  page?: number;
}

export interface ListListingQueueQueryInput {
  status?: ListingStatus;
  page?: number;
  /** Free-text search (item #9) over the listing name, submitter first name,
   * and ref. Undefined/empty ⇒ no search filter. */
  q?: string;
  /** `newest` (default) | `oldest` | `name` (item #9). */
  sort?: ListingQueueSort;
}

/** Per-status counts on `listQueue`'s response (item #8), computed with ONE
 * grouped `GROUP BY status` query — never one query per status (a perf
 * constraint the design spec calls out explicitly). Reflects the same `q`
 * search filter as the page itself, but NOT the `status` filter (that's the
 * one axis the four counts vary across). */
export interface ListingQueueCounts {
  all: number;
  review: number;
  question: number;
  live: number;
}

export interface ListingQueueResult extends Paginated<ListingDTO> {
  counts: ListingQueueCounts;
}

/**
 * What both photo-framing routes answer with: the listing's whole gallery as
 * the read side shows it, framing included, so the client can patch its cached
 * detail from this one response.
 */
export interface ListingPhotoFramingResult {
  photoGallery: ListingGalleryPhotoView[];
}

/**
 * Whether the directory shows this listing to members: live, with its team's
 * pause off. The same rule the directory's own reads apply
 * (`status: Live, isHiddenByOwner: false` in `directory.service.ts`).
 */
function isListingShownInDirectory(
  listing: Pick<Listing, 'status' | 'isHiddenByOwner'>,
): boolean {
  return listing.status === ListingStatus.Live && !listing.isHiddenByOwner;
}

/**
 * The 404 both photo-framing routes answer when the ref names no listing, and
 * the member route also answers when a listing the directory hides is asked
 * for by someone outside its team (see `updatePhotoFraming`).
 */
function photoFramingListingNotFound(): NotFoundException {
  return new NotFoundException({
    message: 'No listing has this reference.',
    code: 'LISTING_NOT_FOUND',
  });
}

/**
 * The stored reference a photo-framing entry names, with our own resolved
 * `/files/<key>` URL collapsed back to its bare key so it matches the gallery.
 *
 * `@IsImageReference()` lets a `null` or empty image through the pipe. Either
 * one reads as the empty reference, which matches no gallery photo, so the
 * save is refused as naming a photo the gallery lacks and the URL helper
 * never sees a value it cannot read.
 */
function photoFramingImageReference(image: string | null | undefined): string {
  return typeof image === 'string' && image.length > 0
    ? storageKeyFromImageUrl(image)
    : '';
}

/**
 * Member-submitted business directory listings (spec §3 Tier 4 "listings").
 * `ref` (`QPL-<year>-<seq>`) is the frontend's path identifier for every
 * mutation (`listings.api.ts`); `GET/PATCH/DELETE /listings/:ref` are all
 * owner-gated (403 for a non-owner caller) — this is the caller's own
 * submission-tracking view, not a public directory browse.
 */
/**
 * What `ListingsService.loadOwnedOrCoManagedOr404` hands back: the listing, and
 * which of the two management seats the caller holds on it.
 *
 * `isOwner: false` therefore means "active co-manager", never "stranger" — a
 * stranger never gets a value out of that gate at all, they get a 404.
 */
export interface ListingManagementAccess {
  listing: Listing;
  isOwner: boolean;
}

/** SEC-160: the slot kinds a listing stores its photos as. */
const LISTING_SLOT_PHOTO_KINDS: readonly SlotPhotoKind[] = [
  'listing-photo',
  'listing-cover',
  'listing-menu',
];

/**
 * ENG-747: the copies among settled adoptions (incoming value to the value
 * the slot stores). An adopted value that differs from the value sent is
 * always a fresh copy; a refused adoption made none.
 */
async function copiedPhotoValuesOf(
  adoptedValueByIncoming: ReadonlyMap<string, Promise<string>>,
): Promise<string[]> {
  const copiedPhotoValues: string[] = [];
  for (const [incomingValue, adoption] of adoptedValueByIncoming) {
    const [outcome] = await Promise.allSettled([adoption]);
    if (outcome.status === 'fulfilled' && outcome.value !== incomingValue) {
      copiedPhotoValues.push(outcome.value);
    }
  }
  return copiedPhotoValues;
}

@Injectable()
export class ListingsService {
  private readonly logger = new Logger(ListingsService.name);

  constructor(
    @InjectRepository(Listing) private readonly listings: Repository<Listing>,
    @InjectRepository(Profile) private readonly profiles: Repository<Profile>,
    @InjectRepository(ListingReview)
    private readonly reviews: Repository<ListingReview>,
    // Moderation audit trail (#16) + Q&A thread (#17).
    @InjectRepository(ListingModerationEvent)
    private readonly moderationEvents: Repository<ListingModerationEvent>,
    @InjectRepository(ListingQuestion)
    private readonly questions: Repository<ListingQuestion>,
    private readonly dataSource: DataSource,
    private readonly messaging: MessagingService,
    private readonly notifications: NotificationsService,
    private readonly storage: StorageService,
    // Files listing disputes + owner-notify tasks through the shared
    // report+moderation pipeline (item #13) rather than a parallel one.
    private readonly reports: ReportsService,
    // Batched crop lookup (`MediaCropService.getMany`) for `photos`'s
    // per-slot `photoCrops` sibling.
    private readonly mediaCropService: MediaCropService,
    // The second management gate's data source: who, besides the owner, may run
    // this listing day to day. `ListingCoManagersService` injects no service
    // from this file, so there is no cycle to break here.
    private readonly coManagers: ListingCoManagersService,
    // PRD-47/48: the one shared emit for "the subject of your review has
    // answered it". `SubmissionsModule` imports `NotificationsModule` and
    // nothing else, so there is no cycle back into this module and no
    // `forwardRef`.
    private readonly reviewReplies: ReviewReplyNotifier,
    private readonly adminQueueNotifications: AdminQueueNotificationsService,
    // The independent-visit tally behind the published three-visit guarantee,
    // read by `setSafeSpace` before a listing may become `verified`.
    // `SafeSpaceVouchesModule` imports no module of this domain (it registers
    // `Listing` and `ListingCoManager` as entities only), so the dependency
    // runs one way and there is no cycle to break here.
    private readonly safeSpaceVisits: SafeSpaceVisitsService,
    // ENG-742: the takedown half of `isPubliclyLinkableListing`, so a moved
    // business can only name a successor the public banner will link to.
    // `ListingsModule` already imports `ContentModerationModule` for
    // `DirectoryService`.
    private readonly contentModeration: ContentModerationService,
    // SEC-160: copy on write, so every listing photo slot stores a key of a
    // listing kind, which the raw key route's listing holder check covers.
    private readonly slotPhotoKeys: SlotPhotoKeysService,
  ) {}

  async create(
    submitterUserId: string,
    dto: CreateListingDto,
  ): Promise<ListingDTO> {
    // The online+mobile rule answers first, ahead of every path rule.
    assertSingleListingKind(dto);
    // Path-branched required fields whose shape is too nested for the DTO's
    // `@ValidateIf` to express (item #2): `hours` (≥1 open day) and the hero
    // photo are required on the `claim` path, optional on `suggest`.
    this.assertPathRequirements(dto);
    // Nothing is stored yet, so a photo the listing references could not
    // serve is refused before the ref is drawn.
    this.assertPublicListingPhotoKeys(dto, null);
    // SEC-160: a library photo of another kind is stored as a listing copy.
    const copiedPhotoValues = await this.adoptListingPhotoKeys(
      dto,
      null,
      submitterUserId,
    );
    const isSuggestion = dto.path === 'suggest';
    // ENG-747: a refusal below (the 18+ rule, a slug clash) or a failed
    // insert removes the copies made above.
    const saved = await this.withPhotoCopiesDiscardedOnFailure(
      copiedPhotoValues,
      async () => {
        // The 18+ terms are the business's own promise, so only a claimant
        // (who runs the business) can accept them. A suggester cannot make it
        // for a business they do not run, the same as staff and the affirming
        // baseline, and a later claim or owner offer does not ask again. A
        // suggestion in the 18+ category is therefore refused whatever the
        // body says.
        const kindFields = this.resolveCreateKindFields(
          dto,
          !isSuggestion && dto.adultTermsAccepted === true,
        );

        const ref = await this.nextRef();
        // A suggestion is held by the platform: no owner until a claim or an
        // owner offer hands it over. The suggester is recorded apart from
        // ownership and their personal answers are not stored, because the
        // listing does not describe them. The affirming baseline waits for
        // the owner, the same as on `adminCreate`.
        return this.createWithUniqueSlug(
          isSuggestion ? null : submitterUserId,
          ref,
          dto,
          isSuggestion
            ? {
                suggestedByUserId: submitterUserId,
                affirmingBaselineAcceptedAt: null,
                ...suggestionOwnerPersonalBlanks(),
                ...kindFields,
              }
            : kindFields,
        );
      },
    );
    // Tell whoever works the listing-submission queue that a listing landed
    // for review. Awaited, but safe to await: `announce` catches everything
    // internally, so a notification failure can never fail the member's
    // submission.
    await this.adminQueueNotifications.announce(
      AdminQueueKey.ListingSubmissions,
      saved.id,
    );
    // A suggested listing is held by the platform, so a human needs to reach
    // out to the business so it can claim or correct the entry. Enqueue that
    // as a task in the shared moderation queue (item #13). Best-effort: the
    // submission never fails because the task could not be filed.
    await this.enqueueOwnerNotifyIfNeeded(submitterUserId, saved, dto);
    return this.buildDTO(saved);
  }

  /**
   * Author a listing for a business that has not joined yet.
   *
   * Four stamps separate this from the member path: no owner, the admin's
   * chosen status, no affirming acceptance, and a record of who authored it.
   * Everything else, including the ref sequence and the slug uniqueness loop,
   * is shared with `create`.
   *
   * `affirmingBaselineAcceptedAt` stays null deliberately. The affirming
   * baseline is a promise the business makes, and an admin writing a page
   * about a venue has not made it on the venue's behalf. The owner accepts it
   * when they take the listing, which is the only moment the stamp means
   * anything.
   *
   * No transaction, matching `create`. The audit row and the queue announce
   * follow a listing that is already committed, and wrapping them would
   * change the shape of the member path this method shares.
   */
  async adminCreate(
    adminUserId: string,
    dto: AdminCreateListingDto,
  ): Promise<ListingDTO> {
    assertSingleListingKind(dto);
    this.assertPathRequirements(dto);
    // Same photo rule as `create`: nothing is stored yet.
    this.assertPublicListingPhotoKeys(dto, null);
    const copiedPhotoValues = await this.adoptListingPhotoKeys(
      dto,
      null,
      adminUserId,
    );
    // ENG-747: same cleanup as `create` when the insert does not land.
    const saved = await this.withPhotoCopiesDiscardedOnFailure(
      copiedPhotoValues,
      async () => {
        // Staff cannot accept the 18+ terms for a business (the admin body
        // has no such field), so a staff-authored listing in that category
        // is refused.
        const kindFields = this.resolveCreateKindFields(dto, false);

        const ref = await this.nextRef();
        return this.createWithUniqueSlug(null, ref, dto, {
          status:
            dto.publishState === 'live'
              ? ListingStatus.Live
              : ListingStatus.Review,
          affirmingBaselineAcceptedAt: null,
          createdByStaffId: adminUserId,
          ...kindFields,
        });
      },
    );

    await this.recordStaffCreated(saved, adminUserId);

    // Only a listing the admin sent to the queue belongs on the queue. One
    // published straight away has already had the decision a moderator would
    // be asked to make, so announcing it would put a settled item on somebody
    // else's desk.
    if (dto.publishState === 'review') {
      await this.adminQueueNotifications.announce(
        AdminQueueKey.ListingSubmissions,
        saved.id,
      );
    }

    return this.buildDTO(saved);
  }

  /**
   * The audit row for a listing the house wrote.
   *
   * `fromStatus` is null because the row is being born here and came from no
   * earlier state. The `reason` names the publish choice in plain language,
   * so the history panel states what the admin decided in words of its own.
   *
   * BEST-EFFORT, and deliberately so: a duplicate listing is worse than a
   * missing history line. By the time this runs the listing is committed and
   * a public page about a real business exists. Letting a failed audit write
   * throw would answer the admin with a 500 that reads as "nothing was
   * created", and the create carries no idempotency key, so their retry
   * writes the business a second page. The single reader of
   * `ListingModerationAction.StaffCreated` is the history panel's
   * `moderationEvents.find`; nothing exports or reconciles on it, and
   * `createdByStaffId`, `status` and `createdAt` on the listing itself still
   * say who authored it, what they chose and when. The warning below names
   * the ref and the admin so the gap stays traceable.
   *
   * Awaited, so its ordering with the queue announce is unchanged.
   */
  private async recordStaffCreated(
    listing: Listing,
    adminUserId: string,
  ): Promise<void> {
    try {
      await this.moderationEvents.save({
        listingId: listing.id,
        actorId: adminUserId,
        action: ListingModerationAction.StaffCreated,
        fromStatus: null,
        toStatus: listing.status,
        reason:
          listing.status === ListingStatus.Live
            ? 'Authored by staff and published straight away.'
            : 'Authored by staff and sent to the moderation queue.',
      });
    } catch (error) {
      this.logger.warn(
        `Could not write the staff_created audit row for listing ${listing.ref} authored by ${adminUserId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /**
   * Files a dispute/claim against a listing through the SHARED report pipeline
   * (item #13) — the very same `reports` table + moderation queue every other
   * report flows through, not a parallel one. Deliberately NOT owner-gated:
   * anyone (including the named business contesting an entry that names it)
   * can dispute, so this only 404s on an unknown `ref`. `ReportsService.create`
   * dedupes one open report per (reporter, subject), so a member spamming the
   * button gets their existing open dispute back rather than piling rows on the
   * mods' desk. The dispute is keyed by the listing's `slug` (the id every other
   * listing report uses), so a listing's disputes/reports group together.
   */
  async dispute(
    ref: string,
    reporterId: string,
    dto: DisputeListingDto,
  ): Promise<ReportDTO> {
    const listing = await this.loadOr404(ref);
    return this.reports.create(reporterId, {
      subjectType: ReportSubjectType.Listing,
      subjectId: listing.slug,
      reasonCode: LISTING_DISPUTE_REASON_CODE,
      detail: dto.reason,
      contactEmail: dto.contactEmail,
    });
  }

  /**
   * Live dedupe search for the wizard (item #5): up to five live listings that
   * either match `name` (case- and accent-insensitive substring, so "Cafe
   * Lux" flags an existing "Café Lux") OR sit within ~150m of
   * the supplied coordinates. Distance is computed per returned row and is
   * `null` for rows matched by name alone when no coordinates were supplied.
   */
  async findSimilar(
    name: string,
    latitude?: number,
    longitude?: number,
    excludeRef?: string,
  ): Promise<SimilarListingDTO[]> {
    const trimmedName = name.trim();
    const hasCoordinates =
      latitude !== undefined &&
      longitude !== undefined &&
      Number.isFinite(latitude) &&
      Number.isFinite(longitude);

    // A 1-2 character term can't use the trigram index and is too noisy to
    // dedupe on; require 2+ characters for the name branch (coordinates still
    // match on their own).
    const useNameMatch = trimmedName.length >= 2;
    if (!useNameMatch && !hasCoordinates) return [];

    const queryBuilder = this.listings
      .createQueryBuilder('listing')
      .where('listing.status = :status', { status: ListingStatus.Live })
      // A listing its owner has paused is out of the directory, so it is not
      // something a new submission can be a duplicate "of" from the
      // submitter's point of view, and surfacing its name/slug/neighbourhood
      // here would announce a business that chose to be withdrawn. A duplicate
      // row landing in the moderation queue is the cheaper problem.
      .andWhere('listing.isHiddenByOwner = false');

    // The edit wizard re-runs this dedupe check against the listing's own
    // (unchanged) name — exclude it so it never surfaces as a duplicate of
    // itself.
    if (excludeRef) {
      queryBuilder.andWhere('listing.ref != :excludeRef', { excludeRef });
    }

    // ~150m expressed as a lat/lng bounding box: 0.00135° latitude ≈ 150m
    // everywhere; longitude degrees shrink with latitude, so divide by
    // cos(latitude) to keep the east-west span ≈150m. A cheap prefilter — the
    // exact great-circle distance is computed in JS below and re-filtered.
    const APPROX_METERS = 150;
    const latitudeDelta = APPROX_METERS / 111_320;
    queryBuilder.andWhere(
      new Brackets((qb) => {
        if (useNameMatch) {
          // Escape the LIKE metacharacters (`\`, `%`, `_`) in the user's term so
          // a business name typed with `%`/`_` matches literally instead of
          // over-matching every row. Backslash first, then the wildcards; the
          // explicit `ESCAPE '\'` makes the escape char independent of server
          // defaults. (Already parameterized — this is over-matching, not
          // injection.) Both sides are accent-folded, so a submitter typing
          // "Cafe" still sees the live "Café" it would duplicate.
          const escapedName = trimmedName
            .toLowerCase()
            .replace(/[\\%_]/g, (metacharacter) => `\\${metacharacter}`);
          qb.orWhere(
            `${foldedHaystack('listing', LISTING_NAME_SEARCH_COLUMNS)} LIKE ${foldedSearchTerm('namePattern')} ESCAPE '\\'`,
            { namePattern: `%${escapedName}%` },
          );
        }
        if (hasCoordinates) {
          const longitudeDelta =
            latitudeDelta /
            Math.max(Math.cos((latitude * Math.PI) / 180), 0.01);
          qb.orWhere(
            'listing.latitude BETWEEN :minLat AND :maxLat AND ' +
              'listing.longitude BETWEEN :minLng AND :maxLng',
            {
              minLat: latitude - latitudeDelta,
              maxLat: latitude + latitudeDelta,
              minLng: longitude - longitudeDelta,
              maxLng: longitude + longitudeDelta,
            },
          );
        }
      }),
    );

    // Bounded prefetch — compute exact distances then take the best five.
    const candidates = await queryBuilder
      .orderBy('listing.created_at', 'DESC')
      .take(25)
      .getMany();

    const scored = candidates.map((listing) => {
      const distanceM =
        hasCoordinates &&
        listing.latitude !== null &&
        listing.longitude !== null
          ? haversineMeters(
              latitude,
              longitude,
              listing.latitude,
              listing.longitude,
            )
          : null;
      return { listing, distanceM };
    });

    // A coordinate-only match must actually be within range (the bounding box
    // is a square that overshoots the 150m circle at the corners); a name match
    // survives regardless of distance. The name check folds both sides the
    // same way the SQL branch does, so a "Café Lux" row found for "Cafe Lux"
    // stays in the result.
    const withinRangeOrNamed = scored.filter(({ listing, distanceM }) => {
      const nameMatches =
        useNameMatch &&
        foldSearchText(listing.name).includes(foldSearchText(trimmedName));
      const nearby = distanceM !== null && distanceM <= APPROX_METERS;
      return nameMatches || nearby;
    });

    // Closest first when a distance is known; named-only matches (null distance)
    // sort last among ties.
    withinRangeOrNamed.sort((first, second) => {
      const firstDistance = first.distanceM ?? Number.POSITIVE_INFINITY;
      const secondDistance = second.distanceM ?? Number.POSITIVE_INFINITY;
      return firstDistance - secondDistance;
    });

    return withinRangeOrNamed
      .slice(0, 5)
      .map(({ listing, distanceM }) =>
        toSimilarListing(
          listing,
          distanceM === null ? null : Math.round(distanceM),
        ),
      );
  }

  /**
   * The online fields a create stores, after the online write rules
   * (`resolveOnlineListingFields`): categories per kind of listing, the main
   * link, the 18+ terms and the blanking for each kind. Run before the ref is
   * drawn, so a refused submission burns no sequence
   * number. A new listing has no stored acceptance, so the 18+ stamp comes
   * only from `isAdultTermsAcceptedNow` and the server clock; a stamp in the
   * body is discarded. `isAdultTermsAcceptedNow` is the body's flag on the
   * claim path only: staff (`adminCreate`) and suggesters pass false, because
   * neither runs the business whose promise the 18+ terms are.
   */
  private resolveCreateOnlineFields(
    dto: ListingCreateInput,
    isAdultTermsAcceptedNow: boolean,
  ): OnlineListingFields {
    return resolveOnlineListingFields(
      pickOnlineListingFields(normalizeCreate(dto)),
      {
        isAdultTermsAcceptedNow,
        storedAdultTermsAcceptedAt: null,
        shouldCheckCategories: true,
        // A new listing that sells online always states its main link.
        shouldRequireMainLink: true,
        now: new Date(),
      },
    );
  }

  /**
   * Every kind-of-listing field a create stores: the online write rules
   * (`resolveCreateOnlineFields`), then the mobile write rules
   * (`resolveMobileListingFields`) over their result, so a location the online
   * rules blanked stays blank, then the attribute rules
   * (`resolveListingAttributeFields`) over the kind and categories those two
   * settled. `online` and `mobile` together are refused first, so that
   * conflict is the error a caller sees ahead of any category, main-link or
   * attribute rule. Runs before the ref is drawn, so a refused submission
   * burns no sequence number, on `create` (claims and suggestions alike) and
   * `adminCreate`.
   */
  private resolveCreateKindFields(
    dto: ListingCreateInput,
    isAdultTermsAcceptedNow: boolean,
  ): OnlineListingFields & MobileListingFields & ListingAttributeFields {
    assertSingleListingKind(dto);
    const onlineFields = this.resolveCreateOnlineFields(
      dto,
      isAdultTermsAcceptedNow,
    );
    const mobileFields = resolveMobileListingFields({
      ...onlineFields,
      mobile: dto.mobile === true,
      mobileDetails: dto.mobileDetails,
    });
    // A new listing carries nothing yet, so no attribute or practice is
    // grandfathered: every one must be offered.
    const attributeFields = resolveListingAttributeFields(
      {
        ...normalizeCreate(dto),
        online: mobileFields.online,
        mobile: mobileFields.mobile,
        cats: onlineFields.cats,
      },
      {
        storedAttributes: [],
        storedInclusionPractices: [],
        hasHighlightsInWrite: dto.highlights !== undefined,
      },
    );
    return { ...onlineFields, ...mobileFields, ...attributeFields };
  }

  /**
   * Claim-path presence checks the DTO cannot express (see `create`): opening
   * hours for a place, opening hours or "by appointment only" for a mobile
   * listing, a delivery option or session format for an online-only listing,
   * and the card's photo (the cover, else the first gallery photo) with its alt
   * text. No-op on the `suggest` path.
   */
  private assertPathRequirements(dto: ListingCreateInput): void {
    if (dto.path !== 'claim') return;

    const missing: string[] = [];
    if (dto.online) {
      // An online-only business has no opening hours to give. What a buyer
      // needs before trusting it is how they get the thing: a delivery option,
      // or for a therapist or a teacher, a session format.
      if (!hasOnlineFulfilmentOrSessionFormat(dto.onlineDetails)) {
        missing.push(
          'a way people get it (a delivery option or a session format)',
        );
      }
    } else {
      // `Object.values` on a fixed-key class widens to `any[]`, so assert the
      // element type back to the day DTO before scanning for an open day.
      const days = (dto.hours ? Object.values(dto.hours) : []) as (
        ListingDayHoursDto | undefined
      )[];
      const hasOpenDay = days.some(
        (day) => day?.open && (day.intervals?.length ?? 0) >= 1,
      );
      if (dto.mobile) {
        // An out-and-about business may work by appointment only, which
        // stands in for opening hours.
        if (!hasOpenDay && dto.mobileDetails?.byAppointment !== true) {
          missing.push('opening hours or "by appointment only"');
        }
      } else if (!hasOpenDay) {
        missing.push('opening hours');
      }
    }
    // The card shows the owner's cover when there is one, else the FIRST photo
    // of the ordered gallery. Either satisfies "a main photo". The detail page
    // leads with that first gallery photo whatever the cover is. Both the card
    // image and the page's lead image must be described: an undescribed one is
    // the accessibility hole the per-photo `alt` field exists to close.
    // Backfilled rows keep their empty alt untouched; this gate only runs on
    // the `claim` submission path.
    const coverPhoto = normalizeCoverPhoto(dto.coverPhoto);
    const firstGalleryPhoto = galleryFromCreateInput(dto)[0];
    if (coverPhoto && !coverPhoto.alt) {
      missing.push('alt text for the cover photo');
    }
    if (!coverPhoto && !firstGalleryPhoto) {
      missing.push('a main photo');
    } else if (firstGalleryPhoto && !firstGalleryPhoto.alt.trim()) {
      missing.push('alt text for the main photo');
    }

    if (missing.length > 0) {
      throw new BadRequestException(
        `Claiming a listing requires ${missing.join(' and ')}.`,
      );
    }
  }

  /**
   * Enqueues an owner-outreach task in the shared moderation queue when a newly
   * created listing was submitted through the suggest path: the platform holds
   * it with no owner, so someone should contact the named business so it can
   * claim or correct the entry. `badge` plays no part: `'friendly'` says the
   * business is LGBTQ+ friendly as opposed to queer-owned, and a claim-path
   * create with that badge already has its owner as the submitter. Filed as a
   * `listing_owner_notify`-coded report against the listing's slug; the
   * submitter is the reporter so a moderator can follow up. The listing's own
   * pasted `evidence` is surfaced to the reviewer by the moderation queue's
   * detail lookup (it reads the live `Listing` row), so it is not duplicated
   * into the report here. Best-effort: a failure to enqueue must leave the
   * already-committed listing in place.
   */
  private async enqueueOwnerNotifyIfNeeded(
    reporterId: string,
    listing: Listing,
    dto: CreateListingDto,
  ): Promise<void> {
    const isSuggested = dto.path === 'suggest';
    if (!isSuggested) return;

    try {
      await this.reports.create(reporterId, {
        subjectType: ReportSubjectType.Listing,
        subjectId: listing.slug,
        reasonCode: 'listing_owner_notify',
        detail:
          `Owner outreach: suggested listing "${listing.name}" ` +
          `(${listing.ref}) awaits contact so the business can claim or ` +
          `correct it.`,
      });
    } catch (error) {
      this.logger.warn(
        `Failed to enqueue owner-notify task for listing ${listing.ref}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /**
   * "Which listings are mine": the ones the member OWNS and the ones they
   * CO-MANAGE, in one page, each row saying which.
   *
   * Leaving the co-managed ones out would have made the feature unreachable.
   * Every management route is keyed by `ref`, and this is the only endpoint
   * that tells a member what their refs are, so a co-manager with no listing on
   * this page has access they cannot navigate to.
   *
   * `managementRole` is what distinguishes them, and it is not decoration: an
   * `owner` row carries the full `ListingDTO`, a `co_manager` row carries the
   * redacted one, so the same page must never be rendered as if every row had
   * the same fields. `toManagedListingDTO` decides per row.
   *
   * THE QUERY. Co-managed ids are fetched first and folded in as an `IN` list
   * rather than joined, which keeps this a single-table query over `listings`
   * with no join at all. That is deliberate: `paginate` uses `.skip()/.take()`,
   * and `.skip()/.take()` with a join plus an ORDER BY on a joined alias is the
   * "column distinctAlias.X does not exist" trap. With no join there is no
   * distinct pass to fall into, and the ORDER BY stays on `listings`' own
   * `created_at`. The id list is bounded in practice by the per-listing cap
   * from the other side, and by how many businesses one person helps run.
   */
  async listMine(
    userId: string,
    query: ListMyListingsQueryInput,
  ): Promise<Paginated<ManagedListingDTO>> {
    const page = normalizePage(query.page);
    const coManagedListingIds =
      await this.coManagers.listingIdsCoManagedBy(userId);

    const qb = this.listings.createQueryBuilder('l');
    if (coManagedListingIds.length > 0) {
      qb.where(
        new Brackets((where) => {
          where
            .where('l.owner_id = :userId', { userId })
            .orWhere('l.id IN (:...coManagedListingIds)', {
              coManagedListingIds,
            });
        }),
      );
    } else {
      qb.where('l.owner_id = :userId', { userId });
    }
    qb.orderBy('l.created_at', 'DESC');

    return paginate(qb, page, async (rows) => {
      if (!rows.length) return [];
      // `ownerId` is NULL for an entry whose owner erased their account
      // (`SetNullContentAuthorFksOnUserErasure1794610000000`): the venue
      // record stays live and unclaimed, with no member to name on it.
      const refs = await new MemberLookup(this.profiles).byUserIds(
        presentActorIds(rows.map((row) => row.ownerId)),
      );
      // ONE batched crop lookup for every row's gallery photos on the
      // page — never a per-row query.
      const crops = await this.mediaCropService.getMany(
        rows.flatMap((row) => listingPhotoKeys(row)),
      );
      return rows.map((row) =>
        toManagedListingDTO(
          toListingDTO(row, actorFromLookup(refs, row.ownerId) ?? null, crops),
          row.ownerId === userId,
        ),
      );
    });
  }

  /**
   * `GET /listings/managed`: the listings the member owns or co-manages that
   * can take a new "Run by" link, for "Run by one of your businesses". Live,
   * shown by their owner and still trading: the listings
   * `ListingRunByService.assertCanRunGatherings` accepts, apart from a
   * moderator takedown, which that check answers with a 400. Sorted by name
   * and bounded by `DEFAULT_LIST_LIMIT`. Co-managed ids are folded in as an
   * `IN` list, the same single-table shape `listMine` uses.
   */
  async listManaged(userId: string): Promise<ManagedListingItem[]> {
    const coManagedListingIds =
      await this.coManagers.listingIdsCoManagedBy(userId);
    const runnableScope = {
      status: ListingStatus.Live,
      isHiddenByOwner: false,
      operatingState: Not(ListingOperatingState.PermanentlyClosed),
    };
    const rows = await this.listings.find({
      where: [
        { ...runnableScope, ownerId: userId },
        ...(coManagedListingIds.length > 0
          ? [{ ...runnableScope, id: In(coManagedListingIds) }]
          : []),
      ],
      select: [
        'id',
        'ref',
        'slug',
        'name',
        'online',
        'mobile',
        'address',
        'hood',
        'latitude',
        'longitude',
      ],
      order: { name: 'ASC' },
      take: DEFAULT_LIST_LIMIT,
    });
    return rows.map((row) => toManagedListingItem(row));
  }

  /** Moderator/admin-only (`ListingsController.listQueue`'s `RolesGuard`
   * gate): every member-submitted listing, optionally filtered by review
   * status and searched/sorted (item #9), plus per-status counts (item #8)
   * — the moderation queue. Mirrors `listMine`'s pagination + owner-ref
   * mapping, minus the owner scope. */
  async listQueue(
    query: ListListingQueueQueryInput,
  ): Promise<ListingQueueResult> {
    const page = normalizePage(query.page);
    const trimmedSearch = query.q?.trim();

    const qb = this.buildQueueSearchQuery(trimmedSearch);
    if (query.status) {
      qb.andWhere('l.status = :status', { status: query.status });
    }
    this.applyQueueSort(qb, query.sort);

    const [paginated, counts] = await Promise.all([
      paginate(qb, page, async (rows) => {
        if (!rows.length) return [];
        // Owners, suggesters and staff authors resolve in the one batch: a
        // suggestion has no owner, so the queue credits the member who sent
        // it, and an admin-added listing credits the staff member who wrote it.
        const refs = await new MemberLookup(this.profiles).byUserIds(
          presentActorIds(
            rows.flatMap((row) => [
              row.ownerId,
              row.suggestedByUserId,
              row.createdByStaffId,
            ]),
          ),
          { inactive: 'include' },
        );
        // ONE batched crop lookup for every row's gallery photos on the
        // page — never a per-row query.
        const crops = await this.mediaCropService.getMany(
          rows.flatMap((row) => listingPhotoKeys(row)),
        );
        return rows.map((row) =>
          toListingDTO(
            row,
            actorFromLookup(refs, row.ownerId) ?? null,
            crops,
            actorFromLookup(refs, row.suggestedByUserId) ?? null,
            actorFromLookup(refs, row.createdByStaffId) ?? null,
          ),
        );
      }),
      this.computeQueueCounts(trimmedSearch),
    ]);

    return { ...paginated, counts };
  }

  /** Base query builder shared by `listQueue`'s page and its counts (item
   * #8/#9): the `status`-independent filters — currently just the search —
   * so the counts query stays "what would this search return, broken down
   * by status" rather than duplicating the search predicate in two places. */
  private buildQueueSearchQuery(
    trimmedSearch: string | undefined,
  ): SelectQueryBuilder<Listing> {
    const qb = this.listings.createQueryBuilder('l');
    if (trimmedSearch) {
      // Joins the submitter's profile so the search can match on their first
      // name too, not just the listing's own name/ref (a moderator often
      // remembers "who submitted this" rather than the business name).
      // The listing name and the submitter's first name are accent-folded on
      // both sides, so "joao" finds "João". The name branch matches the
      // expression `IDX_listings_name_folded_trgm` (1827600000000) indexes,
      // but this query cannot use it: the OR also spans the joined
      // submitter's first name and `l.ref`, and an index on `listings` alone
      // cannot answer an OR with a branch on another table, so the planner
      // scans. Acceptable for a moderator-only, paginated tool. `l.ref` is a
      // generated ASCII reference code, so it keeps its plain ILIKE: folding
      // it would match nothing new.
      // The submitter is the owner, or on a suggestion the platform holds,
      // the member who suggested it (the same fallback as `submitterIdOf`).
      // COALESCE keeps it to one profile per listing, so the grouped status
      // counts built on this query never double-count a row.
      const pattern = `%${escapeLikeTerm(trimmedSearch)}%`;
      qb.leftJoin(
        Profile,
        'submitter',
        'submitter.user_id = COALESCE(l.owner_id, l.suggested_by_user_id)',
      ).andWhere(
        `(${foldedHaystack('l', LISTING_NAME_SEARCH_COLUMNS)} LIKE ${foldedSearchTerm('pattern')} ESCAPE '\\'` +
          ` OR ${foldedHaystack('submitter', ['first_name'])} LIKE ${foldedSearchTerm('pattern')} ESCAPE '\\'` +
          ' OR l.ref ILIKE :pattern)',
        { pattern },
      );
    }
    return qb;
  }

  private applyQueueSort(
    qb: SelectQueryBuilder<Listing>,
    sort: ListingQueueSort | undefined,
  ): void {
    // Entity property paths (`createdAt`), not raw DB columns: when `?q=` is
    // present `buildQueueSearchQuery` adds a submitter `leftJoin`, and `paginate`
    // (skip/take) then routes this through TypeORM's distinct-id pagination pass,
    // which resolves ORDER BY via `findColumnWithPropertyPath` and throws
    // `undefined.databaseName` on a raw column name. (`l.name` already resolves —
    // its property name equals its column name.)
    switch (sort) {
      case 'oldest':
        qb.orderBy('l.createdAt', 'ASC');
        break;
      case 'name':
        qb.orderBy('l.name', 'ASC');
        break;
      case 'newest':
      default:
        qb.orderBy('l.createdAt', 'DESC');
    }
  }

  /** Per-status breakdown of the (optionally search-filtered) queue, in ONE
   * grouped query — never one query per status (perf constraint, item #8).
   * Reuses `buildQueueSearchQuery` so the counts reflect the same `q` filter
   * the page itself does. */
  private async computeQueueCounts(
    trimmedSearch: string | undefined,
  ): Promise<ListingQueueCounts> {
    const rows = await this.buildQueueSearchQuery(trimmedSearch)
      .select('l.status', 'status')
      .addSelect('COUNT(*)', 'count')
      .groupBy('l.status')
      .getRawMany<{ status: ListingStatus; count: string }>();

    const counts: ListingQueueCounts = {
      all: 0,
      review: 0,
      question: 0,
      live: 0,
    };
    for (const row of rows) {
      const count = Number(row.count);
      counts[row.status] = count;
      counts.all += count;
    }
    return counts;
  }

  /**
   * CO-MANAGER-ALLOWED (`loadOwnedOrCoManagedOr404`): the management view of
   * one listing the caller runs.
   *
   * A co-manager's copy carries `managementRole: 'co_manager'` and none of the
   * eight owner-personal fields (see `listing-owner-personal-fields.ts` for
   * what those are and why they leave). That redaction is also what makes the
   * write side ergonomic: the object a co-manager loads here round-trips into
   * `PATCH /listings/:ref` without tripping the owner-personal-field gate,
   * because the keys it would refuse are simply not in it.
   */
  async getByRef(ref: string, userId: string): Promise<ManagedListingDTO> {
    const { listing, isOwner } = await this.loadOwnedOrCoManagedOr404(
      ref,
      userId,
    );
    return this.buildManagedDTO(listing, isOwner);
  }

  /**
   * CO-MANAGER-ALLOWED (`loadOwnedOrCoManagedOr404`): editing the listing's
   * content, which is the single largest thing a co-manager exists to do. The
   * hours, the hours exceptions, the photos and the gallery, the services, the
   * accessibility answers and the attributes are all fields on this one PATCH, so
   * opening this route is what opens all of them.
   *
   * A CO-MANAGER MAY NOT WRITE THE OWNER'S PERSONAL FIELDS, and that is
   * enforced here before anything is read or merged. Hiding those fields on the
   * way out while leaving them patchable on the way in would be a policy in
   * name only. `assertNoOwnerPersonalListingFields` throws 403 rather than
   * dropping them silently; its doc comment argues that choice out in full.
   */
  async update(
    ref: string,
    userId: string,
    dto: UpdateListingDto,
  ): Promise<ManagedListingDTO> {
    const { listing, isOwner } = await this.loadOwnedOrCoManagedOr404(
      ref,
      userId,
    );
    if (!isOwner) {
      assertNoOwnerPersonalListingFields(dto as Record<string, unknown>);
    }

    // Runs BEFORE any mutation (`ListingsController.update` is on
    // `SHARED_UPLOAD_HANDLERS`, so the interceptor's foreign-upload check is
    // exempted for this handler): a co-editor of a claimed listing may re-save
    // a photo whoever uploaded it, but may not point the listing at a NEW
    // upload that is not theirs. The comparison set is every photo reference
    // the listing currently carries, so anything stored and re-sent verbatim
    // passes while a brand-new foreign key is refused.
    //
    // All three request shapes are checked, because each can introduce a
    // reference: the ordered `photoGallery`, the legacy `photos` slot pair and
    // the `coverPhoto`. Every stored shape goes into the comparison set, so a
    // listing whose row predates the backfill still recognises its own photos,
    // and a key moved between the cover and the gallery is still its own.
    this.assertNoForeignListingPhotoIntroduced(listing, userId, dto);
    // The gallery, cover and shop item photos are served by public photo
    // reference, which 404s any key outside `isPublicPhotoKey`, so a new
    // value of another kind is refused here with its reason code.
    this.assertPublicListingPhotoKeys(dto, listing);
    // SEC-160: ownership first (above), then a library photo of another kind
    // is stored as a listing copy; a photo the listing already holds passes.
    const copiedPhotoValues = await this.adoptListingPhotoKeys(
      dto,
      listing,
      userId,
    );

    // The attribute rules run inside `applyListingEdit`, on the row as this
    // PATCH leaves it; an attribute the listing already carries stays
    // savable, so an unrelated edit never forces the owner to delete it first.
    // ENG-747: a refused or rolled back edit removes the copies made above.
    const { saved, orphanedImageKeys } =
      await this.withPhotoCopiesDiscardedOnFailure(copiedPhotoValues, () =>
        this.applyListingEdit(
          listing,
          userId,
          dto,
          ListingModerationAction.OwnerEdited,
          true, // shouldAuditOnlyWhenLive
          true, // shouldStampDetailsConfirmed
        ),
      );
    // Delete-on-replace: any photo object no longer referenced by the saved
    // listing is now orphaned. Best-effort + post-commit: a storage failure
    // must never fail the edit.
    await this.deleteOrphanedObjects(orphanedImageKeys, `listing ${saved.ref}`);
    return this.buildManagedDTO(saved, isOwner);
  }

  /**
   * ADMIN (`AdminListingsController.getEditable`): the listing as its editor
   * loads it, for staff editing a listing the platform holds. Built the way a
   * co-manager sees it, with the owner's personal answers redacted, because
   * staff edit the business and never the person. Readable for any listing;
   * `adminUpdate` is where an owner is refused.
   */
  async getEditableForStaff(ref: string): Promise<ManagedListingDTO> {
    return this.buildManagedDTO(await this.loadOr404(ref), false);
  }

  /**
   * ADMIN (`AdminListingsController.update`): staff edit a listing the
   * platform holds, which is how the admins act for a suggestion or a
   * house-authored listing until someone takes it over.
   *
   * Refused with 409 once the listing has an owner: from then on the owner
   * edits it and staff changes go through edit suggestions. The row is
   * locked for the whole edit, so a claim approved at the same moment either
   * lands first (and this answers 409) or waits for this save.
   *
   * Status is never changed here; publishing stays `setStatus`. The audit row
   * is `staff_edited`, written for every edit that moved a field, live or not.
   *
   * The orphaned photos are deleted after the transaction has committed, the
   * same order `update` keeps, so a rolled-back edit never loses a photo its
   * listing still points at.
   */
  async adminUpdate(
    ref: string,
    staffUserId: string,
    dto: AdminUpdateListingDto,
  ): Promise<ListingDTO> {
    // ENG-747: the copies are made inside the transaction, so they are
    // collected here and removed when it rolls back.
    const copiedPhotoValues: string[] = [];
    const { saved, orphanedImageKeys } =
      await this.withPhotoCopiesDiscardedOnFailure(copiedPhotoValues, () =>
        this.dataSource.transaction(async (manager) => {
          const listing = await manager.getRepository(Listing).findOne({
            where: { ref },
            lock: { mode: 'pessimistic_write' },
          });
          if (!listing) throw new NotFoundException('Listing not found');
          if (listing.ownerId !== null) {
            throw new ConflictException({
              message: 'This listing has an owner now, so its owner edits it.',
              code: 'LISTING_HAS_OWNER',
            });
          }
          // Staff uploads come from the admin's own account, but the photos a
          // suggester uploaded are re-sent on every save. The handler is on
          // `SHARED_UPLOAD_HANDLERS` for that, so this keeps the owner's
          // rule: a stored photo passes, a new upload from anybody else is
          // refused.
          this.assertNoForeignListingPhotoIntroduced(listing, staffUserId, dto);
          // Same public photo rule as the team's `update`.
          this.assertPublicListingPhotoKeys(dto, listing);
          // SEC-160: copy on write needs the locked row's stored photos, so
          // it runs here, after the ownership check against that row.
          copiedPhotoValues.push(
            ...(await this.adoptListingPhotoKeys(dto, listing, staffUserId)),
          );
          return this.applyListingEdit(
            listing,
            staffUserId,
            dto,
            ListingModerationAction.StaffEdited,
            false, // shouldAuditOnlyWhenLive
            false, // shouldStampDetailsConfirmed
            manager,
          );
        }),
      );
    await this.deleteOrphanedObjects(orphanedImageKeys, `listing ${saved.ref}`);
    return this.buildDTO(saved);
  }

  /**
   * ENG-747: awaits `write`; when it fails (a refusal, a slug clash, a
   * rolled back transaction), removes the photo copies
   * `adoptListingPhotoKeys` made for it, with their crop rows, and rethrows
   * the write's own error unchanged. `copiedPhotoValues` is read at failure
   * time, so a write that makes its copies inside its own transaction can
   * fill the array as it goes. The cleanup is best effort and never throws
   * (`SlotPhotoKeysService.discardSlotPhotoCopies`), so it can never mask
   * that error.
   *
   * Chosen over copying after the write: the copy's key has to be in the row
   * the write saves, so copying later would need a second write that can
   * fail on its own, and between the two writes the listing would hold the
   * library photo of another kind that copy on write exists to keep out.
   */
  private async withPhotoCopiesDiscardedOnFailure<WriteResult>(
    copiedPhotoValues: readonly string[],
    write: () => Promise<WriteResult>,
  ): Promise<WriteResult> {
    try {
      return await write();
    } catch (error) {
      if (copiedPhotoValues.length > 0) {
        await this.slotPhotoKeys.discardSlotPhotoCopies(copiedPhotoValues);
      }
      throw error;
    }
  }

  /**
   * The unchanged-value half of the foreign-upload rule, for the listing
   * editors on `SHARED_UPLOAD_HANDLERS` (`ListingsController.update` and
   * `AdminListingsController.update`). An incoming photo key uploaded by
   * somebody else passes only when the listing already carries it; see the
   * call site in `update` for why every request shape and every stored shape
   * is compared. Shop item photos are uploads too, so both their stored and
   * incoming keys take part, and so is the menu file (I5): a menu PDF or
   * photo another member uploaded passes only when the listing already
   * carries it.
   */
  private assertNoForeignListingPhotoIntroduced(
    listing: Listing,
    userId: string,
    dto: UpdateListingDto,
  ): void {
    if (
      dto.photoGallery !== undefined ||
      dto.photos !== undefined ||
      dto.coverPhoto !== undefined ||
      dto.shopItems !== undefined ||
      dto.menu !== undefined
    ) {
      const alreadyStoredPhotoKeys = [
        ...galleryImageReferences(listing.photoGallery),
        ...coverImageReferences(listing.coverPhoto),
        ...shopItemImageReferences(listing.shopItems),
        ...(listing.menu?.file?.url ? [listing.menu.file.url] : []),
        listing.photos?.wide,
        listing.photos?.d1,
        listing.photos?.d2,
        listing.photos?.vibe,
      ];
      const incomingPhotoKeys = [
        ...(dto.photoGallery ?? []).map((photo) => photo.image),
        ...(dto.coverPhoto?.image ? [dto.coverPhoto.image] : []),
        ...(dto.shopItems ?? []).flatMap((item) =>
          item.photo ? [item.photo.image] : [],
        ),
        ...(dto.menu?.file?.url ? [dto.menu.file.url] : []),
        ...(dto.photos
          ? [dto.photos.wide, dto.photos.d1, dto.photos.d2, dto.photos.vibe]
          : []),
      ];
      for (const incomingPhotoKey of incomingPhotoKeys) {
        assertNoForeignUploadIntroduced(
          userId,
          incomingPhotoKey,
          alreadyStoredPhotoKeys,
        );
      }
    }
  }

  /**
   * Refuses a listing photo its public photo reference could never serve:
   * gallery entries (`photoGallery`, or the legacy `photos` slots it is
   * built from), the cover and each shop item photo. Each slot is compared
   * with what that slot stores now (`storedListing`, `null` for a create),
   * so an edit that resends a stored photo, even one that already fails to
   * show, still saves. The menu file is left out: it has its own rule and
   * accepts PDFs.
   */
  private assertPublicListingPhotoKeys(
    dto: Pick<
      ListingCreateInput,
      'photoGallery' | 'photos' | 'coverPhoto' | 'shopItems'
    >,
    storedListing: Listing | null,
  ): void {
    const storedGalleryKeys = storedListing
      ? [
          ...galleryImageReferences(storedListing.photoGallery),
          storedListing.photos?.wide,
          storedListing.photos?.d1,
          storedListing.photos?.d2,
          storedListing.photos?.vibe,
        ]
      : [];
    const incomingGalleryKeys = [
      ...(dto.photoGallery ?? []).map((photo) => photo.image),
      ...(dto.photos
        ? [dto.photos.wide, dto.photos.d1, dto.photos.d2, dto.photos.vibe]
        : []),
    ];
    for (const incomingGalleryKey of incomingGalleryKeys) {
      assertPublicPhotoKey(incomingGalleryKey, storedGalleryKeys, {
        isCopiedToSlotKind: true,
      });
    }
    assertPublicPhotoKey(
      dto.coverPhoto?.image,
      storedListing ? coverImageReferences(storedListing.coverPhoto) : [],
      { isCopiedToSlotKind: true },
    );
    const storedShopItemKeys = storedListing
      ? shopItemImageReferences(storedListing.shopItems)
      : [];
    for (const shopItem of dto.shopItems ?? []) {
      assertPublicPhotoKey(shopItem.photo?.image, storedShopItemKeys, {
        isCopiedToSlotKind: true,
      });
    }
  }

  /**
   * SEC-160, copy on write: rewrites the photo values of `dto` in place so
   * each slot stores a key of a listing kind. A member's own photo of
   * another kind (an avatar, a story cover picked from Your photos) becomes
   * a copy of the slot's kind, so the raw key route applies the listing
   * holder check (SEC-125) to it; see
   * `SlotPhotoKeysService.adoptPhotoKeyForSlot` for what is kept as it is.
   * Call it after the ownership and public photo checks.
   *
   * Slots and kinds: gallery entries, the legacy `photos` slots and shop
   * item photos are `listing-photo`; the cover is `listing-cover`. The menu
   * file is left out: `normalizeListingMenu` accepts `listing-menu` uploads
   * alone, so no photo of another kind can be stored there.
   *
   * Every photo `storedListing` holds counts as already stored, so a resent
   * photo is never copied again, and one value sent to several slots is
   * copied once.
   *
   * ENG-747: returns the copies it made (each adopted value that differs
   * from the value sent), so the caller can remove them when its write
   * fails. When one slot's copy fails, the copies already made for earlier
   * slots are removed here before the refusal goes on.
   */
  private async adoptListingPhotoKeys(
    dto: Pick<
      ListingCreateInput,
      'photoGallery' | 'photos' | 'coverPhoto' | 'shopItems'
    >,
    storedListing: Listing | null,
    actorId: string,
  ): Promise<string[]> {
    const alreadyStoredPhotoKeys = storedListing
      ? [
          ...galleryImageReferences(storedListing.photoGallery),
          ...coverImageReferences(storedListing.coverPhoto),
          ...shopItemImageReferences(storedListing.shopItems),
          ...(storedListing.menu?.file?.url
            ? [storedListing.menu.file.url]
            : []),
          storedListing.photos?.wide,
          storedListing.photos?.d1,
          storedListing.photos?.d2,
          storedListing.photos?.vibe,
        ]
      : [];
    const adoptedValueByIncoming = new Map<string, Promise<string>>();
    const adopt = (value: string, slotKind: SlotPhotoKind): Promise<string> => {
      const cachedAdoption = adoptedValueByIncoming.get(value);
      if (cachedAdoption) return cachedAdoption;
      const adoption = this.slotPhotoKeys.adoptPhotoKeyForSlot(
        value,
        slotKind,
        actorId,
        alreadyStoredPhotoKeys,
      );
      adoptedValueByIncoming.set(value, adoption);
      return adoption;
    };

    try {
      for (const galleryPhoto of dto.photoGallery ?? []) {
        galleryPhoto.image = await adopt(galleryPhoto.image, 'listing-photo');
      }
      const legacyPhotos = dto.photos;
      if (legacyPhotos) {
        for (const slot of ['wide', 'd1', 'd2', 'vibe'] as const) {
          const slotValue = legacyPhotos[slot];
          if (slotValue) {
            legacyPhotos[slot] = await adopt(slotValue, 'listing-photo');
          }
        }
      }
      if (dto.coverPhoto?.image) {
        dto.coverPhoto.image = await adopt(
          dto.coverPhoto.image,
          'listing-cover',
        );
      }
      for (const shopItem of dto.shopItems ?? []) {
        if (shopItem.photo?.image) {
          shopItem.photo.image = await adopt(
            shopItem.photo.image,
            'listing-photo',
          );
        }
      }
    } catch (error) {
      const copiedBeforeFailure = await copiedPhotoValuesOf(
        adoptedValueByIncoming,
      );
      if (copiedBeforeFailure.length > 0) {
        await this.slotPhotoKeys.discardSlotPhotoCopies(copiedBeforeFailure);
      }
      throw error;
    }
    return copiedPhotoValuesOf(adoptedValueByIncoming);
  }

  /**
   * The edit itself, shared by the team's `update` and the staff
   * `adminUpdate`: merge, describe what moved, clear a queer-owned badge the
   * listing no longer matches, save with its audit row, and report the photos
   * the edit orphaned. `auditAction` names the audit row and picks its
   * `reason` (`describeOwnerEdit` or `describeStaffEdit`), and
   * `shouldAuditOnlyWhenLive` keeps the team's rule (an edit to a listing
   * nobody has seen yet tells a moderator nothing) while staff edits are
   * always recorded. `shouldStampDetailsConfirmed` is true for the team
   * only: `detailsConfirmedAt` records the owner vouching for the details,
   * and an admin correcting a platform-held listing is nobody's vouch.
   *
   * With a `manager` the saves ride the caller's transaction; without one,
   * this opens its own around the listing and its audit row, as `update`
   * always has. Either way the orphaned keys go back to the caller, which
   * deletes them from the bucket once it knows the save has committed.
   */
  private async applyListingEdit(
    listing: Listing,
    actorId: string,
    dto: UpdateListingDto,
    auditAction:
      ListingModerationAction.OwnerEdited | ListingModerationAction.StaffEdited,
    shouldAuditOnlyWhenLive: boolean,
    shouldStampDetailsConfirmed: boolean,
    manager?: EntityManager,
  ): Promise<{ saved: Listing; orphanedImageKeys: string[] }> {
    // Snapshot the gallery keys BEFORE the merge so any photo the edit replaces
    // or clears can be deleted from the bucket once the new set has committed.
    const previousImageKeys = this.collectListingImageKeys(listing);
    // Snapshot every column BEFORE the merge, so the edit can be described
    // afterwards. `applyUpdate` replaces the nested `social`/`photos`/`alt`
    // objects rather than mutating them, so this shallow copy stays a faithful
    // "before" picture (see `changedListingFields`).
    //
    // A row written before the online fields existed holds `'{}'`, `'[]'` and
    // six accessibility answers, and an online-only row the old write path
    // saved may still carry a neighbourhood or a pin. Healing it first means
    // the snapshot below and the edited row compare like with like, so an
    // unrelated PATCH writes no audit row and stamps no freshness.
    healStoredListingColumns(listing);
    healStoredMobileDetails(listing);
    listing.menu = healStoredListingMenu(listing.menu);
    if (listing.online) {
      Object.assign(listing, {
        hood: '',
        address: '',
        geocoded: false,
        latitude: null,
        longitude: null,
      });
    }
    const listingBeforeEdit: Listing = { ...listing };
    const wasLive = listing.status === ListingStatus.Live;
    applyUpdate(listing, dto);
    // Rule 1 of the mobile write rules, on the row as the PATCH leaves it and
    // ahead of every other rule. A 400 here leaves nothing saved.
    assertSingleListingKind(listing);
    // The online write rules run on the row as the PATCH leaves it: the
    // category vocabulary for its `online` flag, the main link, the 18+ terms
    // and the blanking for each kind of listing. A 400 here leaves nothing
    // saved. Categories are checked only when this PATCH carries `cats` or
    // `online`, so a legacy category on an older row never blocks an
    // unrelated edit, and the main link is asked for only when it carries
    // `online`, `hasOnlineShop` or `onlineDetails`, so an older online listing
    // with none can still save an unrelated edit. The 18+ stamp comes from
    // the healed row as it stood before this PATCH; a stamp in the body is
    // discarded. Staff can never accept the 18+ terms for a business (the
    // admin DTOs omit the flag), so a staff edit passes false whatever the
    // body holds.
    const isStaffEdit = auditAction === ListingModerationAction.StaffEdited;
    Object.assign(
      listing,
      resolveOnlineListingFields(pickOnlineListingFields(listing), {
        isAdultTermsAcceptedNow:
          !isStaffEdit && dto.adultTermsAccepted === true,
        storedAdultTermsAcceptedAt:
          listingBeforeEdit.onlineDetails.adultTermsAcceptedAt,
        shouldCheckCategories:
          dto.cats !== undefined || dto.online !== undefined,
        shouldRequireMainLink:
          dto.online !== undefined ||
          dto.hasOnlineShop !== undefined ||
          dto.onlineDetails !== undefined,
        now: new Date(),
      }),
    );
    // The mobile write rules on the same row, after the online rules: the
    // details reset for any other kind of listing, the parish and
    // municipality names checked, and a mobile listing with no meeting point
    // left with no location. Every owner and staff edit runs them.
    Object.assign(
      listing,
      resolveMobileListingFields(pickMobileListingFields(listing)),
    );
    // The attribute rules on the same row, after the online and mobile rules
    // settled its kind and categories: an unknown or newly unfit attribute or
    // practice is refused, a stored one stays valid, highlights follow the
    // attributes, and the in-person facts a kind or category no longer allows
    // are cleared. Every owner, co-manager and staff edit runs them. A 400
    // here leaves nothing saved.
    Object.assign(
      listing,
      resolveListingAttributeFields(listing, {
        storedAttributes: listingBeforeEdit.attributes,
        storedInclusionPractices: listingBeforeEdit.inclusionPractices,
        hasHighlightsInWrite: dto.highlights !== undefined,
      }),
    );

    // An owner edit NEVER changes `listing.status`. Once a moderator has
    // approved a listing it stays live through its owner's corrections, and a
    // listing still in `review` or `question` stays exactly where it is.
    // Publication is no longer gated on the edit, so the audit trail carries
    // the edit instead: moderators keep a record of what an owner changed on a
    // live listing (`owner_edited`), which is what the old forced re-review was
    // really providing. A staff edit leaves the status alone just the same.
    //
    // Computed for EVERY listing, live or not, because the freshness stamp
    // below cares only about whether the edit actually moved something. The
    // owner's audit trail still narrows to live listings (`changedFields`
    // right after this), since an `owner_edited` event on a listing that has
    // not been published yet tells a moderator nothing they will not see in
    // the queue.
    const editedFields = changedListingFields(
      listingBeforeEdit,
      listing,
      Object.keys(OWNER_EDITABLE_FIELD_LABELS) as (keyof Listing)[],
    );

    // Editing your details IS confirming them: an owner who just corrected the
    // phone number has, at that moment, looked at the listing and vouched for
    // it. A PATCH that re-sends values already stored changes nothing and so
    // stamps nothing, which is the same "was this a real edit?" test the audit
    // row uses. `detailsConfirmedAt` is deliberately absent from
    // `OWNER_EDITABLE_FIELD_LABELS`, so writing it here can never feed back
    // into `editedFields` or into the audit `reason`. A staff edit leaves the
    // stamp as it was, because the column records the owner's confirmation.
    if (shouldStampDetailsConfirmed && editedFields.length > 0) {
      listing.detailsConfirmedAt = new Date();
    }

    const changedFields =
      shouldAuditOnlyWhenLive && !wasLive ? [] : editedFields;
    const hasIdentityChanged =
      wasLive &&
      changedListingFields(listingBeforeEdit, listing, IDENTITY_LISTING_FIELDS)
        .length > 0;
    const wasQueerOwnedBadgeCleared =
      hasIdentityChanged && listing.queerOwnedVerified;
    if (wasQueerOwnedBadgeCleared) {
      // The moderator confirmed queer ownership of a listing that no longer
      // presents itself the same way. Drop that confirmation and let them
      // re-make it, rather than let a renamed or re-badged listing inherit a
      // badge it was never granted. This is a badge change only: the listing
      // stays live and publicly visible throughout.
      listing.queerOwnedVerified = false;
      // The provenance goes with it. A verifier name, a confirmation date and
      // an expiry left standing under a withdrawn badge would describe a
      // confirmation that no longer applies to the listing as it now reads.
      clearQueerOwnedProvenance(listing);
    }

    // The listing save and its audit event are two writes with no external I/O
    // between them, so they run in one transaction, the same shape `setStatus`
    // uses for the moderator-initiated equivalent. `actorId` is whoever made
    // the edit, because the event records exactly that: the owner or a
    // co-manager on `update`, the admin on `adminUpdate`. With a `manager` the
    // caller's transaction already wraps both writes. `fromStatus`/`toStatus`
    // are both null, because an edit moves no moderation state.
    const writeEdit = async (
      entityManager: EntityManager,
    ): Promise<Listing> => {
      const savedListing = await entityManager.save(listing);
      if (changedFields.length > 0) {
        await entityManager.save(ListingModerationEvent, {
          listingId: savedListing.id,
          actorId,
          action: auditAction,
          fromStatus: null,
          toStatus: null,
          reason:
            auditAction === ListingModerationAction.StaffEdited
              ? describeStaffEdit(changedFields, wasQueerOwnedBadgeCleared)
              : describeOwnerEdit(changedFields, wasQueerOwnedBadgeCleared),
          changedFields: [...changedFields],
        });
      }
      return savedListing;
    };
    let saved: Listing;
    if (manager) {
      saved = await writeEdit(manager);
    } else if (changedFields.length > 0) {
      saved = await this.dataSource.transaction(writeEdit);
    } else {
      saved = await this.listings.save(listing);
    }
    const survivingImageKeys = new Set(this.collectListingImageKeys(saved));
    return {
      saved,
      orphanedImageKeys: previousImageKeys.filter(
        (key) => !survivingImageKeys.has(key),
      ),
    };
  }

  /**
   * Owner-only (`loadOwnedOr404`, the same gate as `update`/`remove`): declare
   * whether the business is still trading.
   *
   * This is the business reporting on itself, so it deliberately does NOT
   * touch `listing.status`, does not write a moderation event, and does not
   * send the listing back for re-review (there is no re-review path any more).
   * A permanently closed venue stays exactly as `live` as it was; what changes
   * is that `DirectoryService` stops surfacing it in browse, search, map and
   * safe-space results while its detail page, its reviews and this closure
   * notice all keep resolving.
   *
   * The supporting fields are rewritten from the body every time rather than
   * merged, so a listing that reopens cannot keep the note and forwarding
   * address of the closure it just left behind.
   */
  async setOperatingState(
    ref: string,
    userId: string,
    dto: UpdateOperatingStateDto,
  ): Promise<ManagedListingDTO> {
    const { listing, isOwner } = await this.loadOwnedOrCoManagedOr404(
      ref,
      userId,
    );

    const hasStateChanged = listing.operatingState !== dto.state;
    listing.operatingState = dto.state;

    if (dto.state === ListingOperatingState.Open) {
      // Back to normal trading: nothing about the closure is true any more.
      listing.operatingStateNote = '';
      listing.operatingStateSetAt = null;
      listing.movedToAddress = '';
      listing.movedToListingId = null;
    } else {
      listing.operatingStateNote = dto.note ?? '';
      // Stamped only when the STATE moved. Rewording the note months later
      // must not reset "temporarily closed since 4 March" to today, because
      // the date a reader cares about is when the business shut, not when its
      // owner last polished the wording.
      if (hasStateChanged || listing.operatingStateSetAt === null) {
        listing.operatingStateSetAt = new Date();
      }
      if (dto.state === ListingOperatingState.Moved) {
        // `movedToAddress` is required by the DTO on this branch.
        listing.movedToAddress = dto.movedToAddress ?? '';
        listing.movedToListingId = await this.resolveSuccessorListingId(
          listing,
          dto.movedToListingId ?? null,
          userId,
        );
      } else {
        // A closure is not a move: a forwarding address left over from an
        // earlier `moved` state would read as a live destination.
        listing.movedToAddress = '';
        listing.movedToListingId = null;
      }
    }

    const saved = await this.listings.save(listing);
    return this.buildManagedDTO(saved, isOwner);
  }

  /**
   * Validates the successor listing a `moved` business points at. `null` in,
   * `null` out (most moves have no successor row).
   *
   * A successor must be a real listing, must not be the listing itself (a
   * business cannot have moved to where it already is, and a self-reference
   * would make the banner link to the page it sits on), and must be `live`
   * and publicly reachable: pointing at a listing still in review, or at one
   * its owner has hidden, would publish a link to a page the public cannot
   * open.
   *
   * SEC-148. The successor must also be a listing the caller owns or holds an
   * active co-manager seat on, so a business cannot announce that it "moved
   * to" a competitor. A listing that does not exist gets the same answer as
   * somebody else's (`MOVED_TO_LISTING_NOT_YOURS`), so this route cannot be
   * used to probe which listing ids exist.
   */
  private async resolveSuccessorListingId(
    listing: Listing,
    successorListingId: string | null,
    userId: string,
  ): Promise<string | null> {
    if (successorListingId === null) return null;
    if (successorListingId === listing.id) {
      throw new BadRequestException(
        'A listing cannot point at itself as the place it moved to',
      );
    }
    const successor = await this.listings.findOne({
      where: { id: successorListingId },
    });
    const coManagedListingIds = new Set(
      await this.coManagers.listingIdsCoManagedBy(userId),
    );
    const takenDownSlugs =
      successor === null
        ? new Set<string>()
        : await takenDownListingSlugs(this.contentModeration, [successor.slug]);
    const refusal =
      successor === null
        ? 'not_yours'
        : ListingsService.successorRefusal(
            listing,
            successor,
            userId,
            coManagedListingIds,
            takenDownSlugs,
          );
    if (refusal === 'not_yours') {
      throw new BadRequestException(
        codedErrorBody(
          LISTING_ERROR_CODE.MOVED_TO_LISTING_NOT_YOURS,
          'A moved business can only point at another listing you own or co-manage.',
        ),
      );
    }
    if (refusal === 'not_live') {
      throw new BadRequestException(
        codedErrorBody(
          LISTING_ERROR_CODE.MOVED_TO_LISTING_NOT_LIVE,
          'That listing is not a live listing in the directory',
        ),
      );
    }
    return successorListingId;
  }

  /**
   * ENG-742. The one rule for which listing a moved business may name as its
   * new home, read by both the write check (`resolveSuccessorListingId`) and
   * the editor's picker (`listMovedToCandidates`), so the picker can never
   * offer a listing the save then refuses. `null` means acceptable.
   *
   * The caller must own the successor or hold an active co-manager seat on it
   * (`not_yours`), and the public banner must be able to link to it
   * (`not_live`): `isPubliclyLinkableListing`, the very rule
   * `DirectoryService.resolveMovedToListing` reads, so live, shown by its
   * owner, still trading (permanently closed is out), outside the 18+ category
   * and free of a moderator takedown (`takenDownSlugs`). The listing itself
   * is `self`: a business cannot
   * have moved to where it already is.
   */
  private static successorRefusal(
    listing: Pick<Listing, 'id'>,
    successor: Pick<Listing, 'id' | 'ownerId'> & PublicLinkFields,
    userId: string,
    coManagedListingIds: ReadonlySet<string>,
    takenDownSlugs: ReadonlySet<string>,
  ): 'self' | 'not_yours' | 'not_live' | null {
    if (successor.id === listing.id) return 'self';
    const isCallerSuccessorManager =
      successor.ownerId === userId || coManagedListingIds.has(successor.id);
    if (!isCallerSuccessorManager) return 'not_yours';
    if (!isPubliclyLinkableListing(successor, takenDownSlugs)) {
      return 'not_live';
    }
    return null;
  }

  /**
   * `GET /listings/:ref/moved-to-candidates` (ENG-742): the listings the
   * editor offers as a moved business's new home. Same gate as the
   * operating-state write (`loadOwnedOrCoManagedOr404`), and every row passes
   * `successorRefusal`, the rule the write applies. The query only narrows
   * the rows it reads; the predicate decides. Sorted by name and bounded by
   * `DEFAULT_LIST_LIMIT`.
   */
  async listMovedToCandidates(
    ref: string,
    userId: string,
  ): Promise<MovedToCandidateItem[]> {
    const { listing } = await this.loadOwnedOrCoManagedOr404(ref, userId);
    const coManagedListingIdList =
      await this.coManagers.listingIdsCoManagedBy(userId);
    const coManagedListingIds = new Set(coManagedListingIdList);
    const liveScope = { status: ListingStatus.Live, isHiddenByOwner: false };
    // The listing itself is left to the predicate (`self`), which keeps the
    // co-managed arm a plain `IN`.
    const rows = await this.listings.find({
      where: [
        { ...liveScope, ownerId: userId },
        ...(coManagedListingIdList.length > 0
          ? [{ ...liveScope, id: In(coManagedListingIdList) }]
          : []),
      ],
      select: ['id', 'name', 'address', 'ownerId', ...PUBLIC_LINK_COLUMNS],
      order: { name: 'ASC' },
      take: DEFAULT_LIST_LIMIT,
    });
    const takenDownSlugs = await takenDownListingSlugs(
      this.contentModeration,
      rows.map((row) => row.slug),
    );
    return rows
      .filter(
        (row) =>
          ListingsService.successorRefusal(
            listing,
            row,
            userId,
            coManagedListingIds,
            takenDownSlugs,
          ) === null,
      )
      .map((row) => toMovedToCandidateItem(row));
  }

  /**
   * Owner-only: "these details are still accurate", and nothing else.
   *
   * Deliberately the cheapest write in this service. It does not touch
   * `status`, does not write an `owner_edited` moderation event, does not
   * clear the `queerOwnedVerified` badge, and does not rebuild the listing
   * payload on the way out: one owner-scoped SELECT, one single-column UPDATE,
   * and a tiny response. Nothing about the listing changed, so there is
   * nothing for a moderator to review and nothing for the caller to re-render
   * beyond the stamp itself. That cheapness is the feature: an owner should be
   * able to press this whenever they think of it.
   *
   * A real edit stamps the same column from `update()`, on the principle that
   * editing your details is confirming them.
   */
  async confirmDetails(
    ref: string,
    userId: string,
  ): Promise<ConfirmedDetailsDTO> {
    // CO-MANAGER-ALLOWED. "Still accurate" is a statement about the business's
    // details, and the person who keeps those details current is exactly who
    // should be able to make it. The response carries no listing fields at all,
    // so there is nothing here to redact.
    const { listing } = await this.loadOwnedOrCoManagedOr404(ref, userId);
    const confirmedAt = new Date();
    await this.listings.update(
      { id: listing.id },
      { detailsConfirmedAt: confirmedAt },
    );
    return { ref: listing.ref, detailsConfirmedAt: confirmedAt.toISOString() };
  }

  /**
   * OWNER ONLY, and it stays on `loadOwnedOr404` deliberately.
   *
   * This is a hard delete of the business's page along with its reviews, its
   * Q&A and its photo objects. It is the one act on a listing that cannot be
   * undone by whoever comes next, so it belongs to the one person accountable
   * for the listing. A co-manager who needs the page to stop showing has
   * `setDirectoryVisibility`, which is reversible and destroys nothing.
   */
  async remove(ref: string, userId: string): Promise<void> {
    const listing = await this.loadOwnedOr404(ref, userId);
    const imageKeys = this.collectListingImageKeys(listing);
    await this.listings.remove(listing);
    // The row (and its cascade) is gone — its photo objects live outside
    // Postgres and would otherwise keep serving. Best-effort, post-delete.
    await this.deleteOrphanedObjects(imageKeys, `removed listing ${ref}`);
  }

  /**
   * Moderator/admin hard-deletes any listing, regardless of owner. Distinct
   * from `remove(ref, userId)` above, which is owner-gated via `loadOwnedOr404`;
   * this path is reached only through the role-guarded moderation route.
   * `actorId`/`reason` back the audit event (item #16) and the best-effort
   * word to the submitter: a DM to an owner (item #15), or the
   * `listing_suggestion_removed` bell notification to a suggester (PRD-433).
   */
  async removeByModerator(
    ref: string,
    actorId: string,
    reason?: string,
  ): Promise<void> {
    const listing = await this.loadOr404(ref);
    const imageKeys = this.collectListingImageKeys(listing);
    // Captured before the transactional remove — TypeORM clears an entity's
    // primary key(s) after `manager.remove()`, and defensively snapshotting
    // every field this method still needs afterward avoids relying on which
    // non-PK fields happen to survive that mutation.
    const listingId = listing.id;
    const listingRef = listing.ref;
    const listingName = listing.name;
    const listingSlug = listing.slug;
    const recipientId = submitterIdOf(listing);
    const isForSuggester = isSubmitterTheSuggester(listing);
    const previousStatus = listing.status;

    await this.dataSource.transaction(async (manager) => {
      await manager.save(ListingModerationEvent, {
        listingId,
        actorId,
        action: ListingModerationAction.Removed,
        fromStatus: previousStatus,
        toStatus: null,
        reason: reason ?? null,
      });
      await manager.remove(listing);
    });

    await this.deleteOrphanedObjects(
      imageKeys,
      `moderated listing ${listingRef}`,
    );

    if (recipientId && isForSuggester) {
      await this.notifySuggesterBestEffort(
        NotificationType.ListingSuggestionRemoved,
        { ref: listingRef, recipientId, name: listingName, slug: listingSlug },
        reason,
      );
    } else if (recipientId) {
      await this.notifySubmitterBestEffort(
        actorId,
        { ref: listingRef, recipientId },
        this.removalMessage(listingName, reason),
      );
    }
  }

  /**
   * Moderator/admin-only: applies one status transition to many listings in
   * a single transaction, one `bulk_status` moderation event per listing
   * (item #16), returning which refs actually updated vs. which refs weren't
   * found. An unknown ref is the only failure mode inside the loop — it's
   * skipped, not aborted, so one typo in a multi-select doesn't sink the
   * whole batch; a genuine DB error instead propagates out of the
   * transaction and rolls everything back (a 500 for the request). One
   * batched `find(... In(refs))` prefetches every listing up front (capped
   * at 200 refs by `BulkStatusDto`) instead of one `findOne` per ref inside
   * the loop. A no-op ref (already at the target status) is still reported
   * `updated` but writes no event and sends no notification of either kind.
   *
   * Notification mirrors the single-listing `setStatus` branching exactly,
   * per listing whose status actually changed, once the transaction has
   * committed: a transition INTO Live creates the same best-effort
   * `ListingApproved` persisted notification `setStatus` creates
   * (`notifyApprovedBestEffort`); every OTHER real transition of an owned
   * listing instead best-effort DMs its owner (`notifySubmitterBestEffort`,
   * item #15, mirrors `bulkRemove`'s notify pass). On a suggestion the
   * platform holds, every real transition instead writes the suggester the
   * matching `listing_suggestion_*` bell notification
   * (`notifySuggesterBestEffort`, PRD-433). Never two for the same listing.
   */
  async bulkSetStatus(
    refs: string[],
    status: ListingStatus,
    actorId: string,
    reason?: string,
  ): Promise<BulkListingResultDTO> {
    const updated: string[] = [];
    const failed: string[] = [];
    // A listing whose submitter is told once the transaction commits.
    type SubmitterTarget = { ref: string; recipientId: string; name: string };
    const approvedTargets: { recipientId: string; slug: string }[] = [];
    // A suggestion the platform holds: its suggester gets a bell notification.
    const suggesterTargets: (SubmitterTarget & { slug: string })[] = [];
    // An owned listing sent away from Live: its owner gets the moderator DM.
    const ownerSentBackTargets: SubmitterTarget[] = [];

    await this.dataSource.transaction(async (manager) => {
      const listingsRepo = manager.getRepository(Listing);
      const foundListings = await listingsRepo.find({
        where: { ref: In(refs) },
      });
      const listingByRef = new Map(
        foundListings.map((listing) => [listing.ref, listing]),
      );

      // SEC-144. The bulk route is the same status decision as `setStatus`,
      // so a batch holding a listing the actor owns, co-manages or suggested
      // is refused whole, before any write, naming those refs.
      const coManagedListingIds = new Set(
        await this.coManagers.listingIdsCoManagedBy(actorId),
      );
      const actorStakeRefs = foundListings
        .filter(
          (listing) =>
            listing.ownerId === actorId ||
            listing.suggestedByUserId === actorId ||
            coManagedListingIds.has(listing.id),
        )
        .map((listing) => listing.ref);
      if (actorStakeRefs.length > 0) {
        throw new ForbiddenException(
          codedErrorBody(
            LISTING_ERROR_CODE.LISTING_STATUS_SELF_REVIEW,
            'You run or suggested some of these listings, so another reviewer has to set their status.',
            { refs: actorStakeRefs },
          ),
        );
      }

      for (const ref of refs) {
        const listing = listingByRef.get(ref);
        if (!listing) {
          failed.push(ref);
          continue;
        }

        const previousStatus = listing.status;
        if (previousStatus !== status) {
          listing.status = status;
          await listingsRepo.save(listing);
          await manager.save(ListingModerationEvent, {
            listingId: listing.id,
            actorId,
            action: ListingModerationAction.BulkStatus,
            fromStatus: previousStatus,
            toStatus: status,
            reason: reason ?? null,
          });
          const recipientId = submitterIdOf(listing);
          if (recipientId) {
            if (isSubmitterTheSuggester(listing)) {
              suggesterTargets.push({
                ref: listing.ref,
                recipientId,
                name: listing.name,
                slug: listing.slug,
              });
            } else if (status === ListingStatus.Live) {
              approvedTargets.push({ recipientId, slug: listing.slug });
            } else {
              ownerSentBackTargets.push({
                ref: listing.ref,
                recipientId,
                name: listing.name,
              });
            }
          }
        }
        updated.push(ref);
      }
    });

    for (const target of approvedTargets) {
      await this.notifyApprovedBestEffort(target.recipientId, target.slug);
    }
    for (const target of suggesterTargets) {
      await this.notifySuggesterBestEffort(
        SUGGESTER_NOTIFICATION_FOR_STATUS[status],
        target,
        reason,
      );
    }
    for (const target of ownerSentBackTargets) {
      await this.notifySubmitterBestEffort(
        actorId,
        target,
        this.statusChangeMessage(target.name, status, reason),
      );
    }

    return { updated, failed };
  }

  /**
   * Moderator/admin-only: hard-deletes many listings in a single
   * transaction, one `removed` moderation event per listing (item #16), then
   * best-effort tells each removed listing's submitter once the transaction
   * has committed: an owner by DM (item #15), a suggester through the
   * `listing_suggestion_removed` bell notification (PRD-433). Mirrors `bulkSetStatus`'s
   * skip-unknown-refs/report-failed semantics and its batched `find(...
   * In(refs))` prefetch (capped at 200 refs by `BulkRemoveDto`) instead of
   * one `findOne` per ref inside the loop.
   */
  async bulkRemove(
    refs: string[],
    actorId: string,
    reason?: string,
  ): Promise<BulkListingResultDTO> {
    const updated: string[] = [];
    const failed: string[] = [];
    const orphanedImageKeys: string[] = [];
    const notifyTargets: {
      ref: string;
      name: string;
      slug: string;
      recipientId: string;
      isForSuggester: boolean;
    }[] = [];

    await this.dataSource.transaction(async (manager) => {
      const listingsRepo = manager.getRepository(Listing);
      const foundListings = await listingsRepo.find({
        where: { ref: In(refs) },
      });
      const listingByRef = new Map(
        foundListings.map((listing) => [listing.ref, listing]),
      );

      for (const ref of refs) {
        const listing = listingByRef.get(ref);
        if (!listing) {
          failed.push(ref);
          continue;
        }

        orphanedImageKeys.push(...this.collectListingImageKeys(listing));
        const recipientId = submitterIdOf(listing);
        if (recipientId) {
          notifyTargets.push({
            ref: listing.ref,
            name: listing.name,
            slug: listing.slug,
            recipientId,
            isForSuggester: isSubmitterTheSuggester(listing),
          });
        }

        await manager.save(ListingModerationEvent, {
          listingId: listing.id,
          actorId,
          action: ListingModerationAction.Removed,
          fromStatus: listing.status,
          toStatus: null,
          reason: reason ?? null,
        });
        await listingsRepo.remove(listing);
        updated.push(ref);
      }
    });

    await this.deleteOrphanedObjects(
      orphanedImageKeys,
      'bulk-removed listings',
    );

    for (const target of notifyTargets) {
      if (target.isForSuggester) {
        await this.notifySuggesterBestEffort(
          NotificationType.ListingSuggestionRemoved,
          target,
          reason,
        );
      } else {
        await this.notifySubmitterBestEffort(
          actorId,
          target,
          this.removalMessage(target.name, reason),
        );
      }
    }

    return { updated, failed };
  }

  /**
   * Owner-gated: post (or overwrite) the listing owner's single public reply
   * to one of the listing's reviews. Placed here alongside the other
   * owner-gated `:ref` mutations rather than `DirectoryService` (where
   * `addReview`/`listReviews` live) so the ownership check stays consistent
   * with `update`/`remove`/`getByRef`; `DirectoryService` never enforces
   * ownership. The review is scoped to this listing so a reply can't be
   * attached to a review on a different owner's listing via a guessed id.
   *
   * The review's author is told about a FIRST reply and about nothing else;
   * `notifyReviewRepliedBestEffort` below carries that whole decision.
   */
  async replyToReview(
    ref: string,
    userId: string,
    reviewId: string,
    dto: ReplyToReviewDto,
  ): Promise<ReviewDTO> {
    // CO-MANAGER-ALLOWED. The reply publishes as the business's single owner
    // reply either way; it is signed by the venue, not by the person typing,
    // so nothing about the co-manager reaches the public page. `ReviewDTO`
    // carries no listing fields, so there is nothing to redact.
    const { listing, isOwner } = await this.loadOwnedOrCoManagedOr404(
      ref,
      userId,
    );

    const review = await this.reviews.findOne({
      where: { id: reviewId, listingId: listing.id },
    });
    if (!review) {
      throw new NotFoundException('Review not found');
    }

    // `ReplyToReviewDto`'s `@IsNotEmpty` only rejects an empty string, not a
    // whitespace-only one — a body of `" "` passes validation, trims to `""`,
    // and would otherwise save a blank `ownerReplyText` alongside a real
    // `ownerRepliedAt`; `toReviewDTO`'s truthy check on `ownerReplyText` then
    // renders that as `ownerReply: null` everywhere, so the timestamp would
    // silently strand in the DB with no visible reply. Re-check post-trim.
    const text = dto.text.trim();
    if (!text) {
      throw new BadRequestException('Reply cannot be empty');
    }

    // Whether this is the business's FIRST reply to this review or an
    // overwrite of one it already had. Read BEFORE the assignment below,
    // because it is the only thing that decides whether the reviewer hears
    // about it at all. The truthy test is the same one `toReviewDTO` applies
    // to `ownerReplyText`, so "already replied" means exactly what the public
    // page has been showing as a reply.
    const isFirstReply = !review.ownerReplyText;

    review.ownerReplyText = text;
    review.ownerRepliedAt = new Date();
    const saved = await this.reviews.save(review);

    // After the write, and unable to fail it: the reply has committed and the
    // notifier swallows its own errors.
    await this.notifyReviewRepliedBestEffort({
      review: saved,
      listing,
      replierUserId: userId,
      isReplierOwner: isOwner,
      isFirstReply,
    });

    // The reply's author is the owner, but the returned row still represents
    // the reviewer — resolve their profile so the DTO keeps the avatar + link.
    const author = saved.reviewerId
      ? await this.profiles.findOne({
          where: { userId: saved.reviewerId },
          select: { slug: true, avatarUrl: true },
        })
      : null;
    return toReviewDTO(
      saved,
      author ? { slug: author.slug, avatarUrl: author.avatarUrl } : null,
    );
  }

  /**
   * Best-effort "the business you reviewed has answered you" notification to
   * the review's author (PRD-47/48). Never throws: `ReviewReplyNotifier`
   * swallows its own failures, and the reply has already committed by the time
   * this runs, so nothing here can roll it back.
   *
   * ON THE FIRST REPLY ONLY, and that is a safety decision rather than a
   * de-duplication convenience. A listing carries ONE owner reply and
   * `replyToReview` overwrites it in place, so an owner who re-saved it would
   * otherwise be able to ring the reviewer's bell as often as they cared to
   * retype it. The reviewer is the less powerful party here and has no way to
   * mute a business, so an edited reply stays silent: the current text is
   * always on the page the first row already links to, and an owner with
   * something genuinely new to say has the public reply itself to say it in.
   *
   * IT NAMES THE REPLIER ONLY WHERE THE PUBLIC PAGE ALREADY DOES. The
   * published reply is signed by the business and carries no person at all
   * (`ReviewOwnerReplyDTO` is text plus a timestamp), a co-manager is invisible
   * on the public page by design (`listing-owner-personal-fields.ts`), and an
   * owner on `visibility: 'anon'`/`'role'`, or one who withheld
   * `linkToProfile`, has told this platform not to tie their name to this
   * business. Passing them as the actor puts their face, name and profile link
   * in the reviewer's bell, which outs them off the back of a reply the page
   * itself attributes to nobody. So the actor rides along only where
   * `isOwnerPubliclyNamed` says the public detail read already links the owner's
   * QueerPulse profile. Every other reply reads as "Someone replied to your
   * review of <business>", exactly as the page reads.
   *
   * `isOwnerPubliclyNamed` is the SAME exported predicate `ownerIdentity` in
   * `listing-response.ts` uses to build the public page. It was a hand-copied
   * duplicate here until the two copies were merged: a privacy rule written
   * twice drifts, and drift in this direction names somebody who asked not to
   * be named.
   *
   * WITHHOLDING THE NAME DOES NOT WITHHOLD THE BLOCK/MUTE GATE. The replier
   * rides along as `blockGateActorId` on every call, named or not, so a
   * reviewer who has blocked this owner or co-manager is still unreachable
   * through the bell. That is a second field because it was one field until
   * recently: `replyingSubjectId` carried both jobs, so passing `null` to hide
   * an anonymous owner's name also dropped the gate and delivered the row to
   * somebody who had blocked them.
   */
  private async notifyReviewRepliedBestEffort(options: {
    review: ListingReview;
    listing: Listing;
    replierUserId: string;
    isReplierOwner: boolean;
    isFirstReply: boolean;
  }): Promise<void> {
    const { review, listing, replierUserId, isReplierOwner, isFirstReply } =
      options;
    if (!isFirstReply) return;
    // `listing_reviews.reviewer_id` is `ON DELETE SET NULL`, so an erased
    // account leaves the review standing with nobody left to tell.
    // `ReviewReplyNotifier` guards this too; returning here keeps the intent
    // legible at the site that knows why the column is nullable.
    if (!review.reviewerId) return;
    // Somebody answering their own review, which IS reachable:
    // `DirectoryService.addReview` blocks only `listing.ownerId`, so a
    // co-manager can review the listing they help run and then reply to it.
    // The notifier guards this too, off `blockGateActorId` (the real replier,
    // which this site now passes), so the two agree. Kept here because this is
    // the site that knows a co-manager can be their own reviewer, and because
    // the notifier's guard used to read the NAMED replier and so was blind to
    // exactly this case.
    if (replierUserId === review.reviewerId) return;

    // A co-manager is never the subject of the question, so `isReplierOwner`
    // gates it before the listing's own visibility is consulted at all.
    const isReplierNamedOnThePage =
      isReplierOwner && isOwnerPubliclyNamed(listing);

    try {
      await this.reviewReplies.notifyReviewReplied({
        reviewAuthorId: review.reviewerId,
        replyingSubjectId: isReplierNamedOnThePage ? replierUserId : null,
        // The member who actually typed the reply, passed whether or not the
        // row above is allowed to name them. This is what
        // `NotificationsService.create`'s block/mute gate keys on, so a
        // reviewer who blocked this owner or co-manager stays unreachable even
        // on the rows that name nobody. Withholding a name must never withhold
        // the safety gate with it.
        blockGateActorId: replierUserId,
        subjectLabel: listing.name,
        // `sourceHrefFromPayload` resolves `listing` + `listingSlug` to the
        // business detail page, which is where the reply is published, so this
        // row is genuinely clickable.
        deepLinkSource: 'listing',
        deepLinkSlug: listing.slug,
      });
    } catch (error) {
      // Belt and braces. `ReviewReplyNotifier` already swallows its own
      // failures, so nothing should reach here; the guard is what makes this
      // method's name true no matter what that class does later.
      this.logger.warn(
        `Failed to notify a reply to review ${review.id}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  // Moderator/admin-only (`ListingsController.setStatus`'s `RolesGuard`
  // gate) — any of the three statuses is directly settable; there's no
  // narrower transition graph in the spec's contract. `actorId` is the
  // acting moderator (recorded on the moderation event, item #16, and used
  // as the DM sender when notifying an owner, item #15); `reason` is
  // optional free text from the moderator, also recorded on the event and
  // passed on to the owner or suggester.
  async setStatus(
    ref: string,
    status: ListingStatus,
    actorId: string,
    reason?: string,
  ): Promise<ListingDTO> {
    const listing = await this.loadOr404(ref);
    // SEC-144. Whoever owns, co-manages or suggested the listing never sets
    // its moderation status, in either direction: a second reviewer decides.
    await this.refuseListingStakeholder(
      listing,
      actorId,
      LISTING_ERROR_CODE.LISTING_STATUS_SELF_REVIEW,
      'You run or suggested this listing, so another reviewer has to set its status.',
    );
    const previousStatus = listing.status;
    const wasLive = previousStatus === ListingStatus.Live;
    const statusChanged = previousStatus !== status;

    // The status save and its audit event are two writes with no external
    // I/O between them, so they run in one transaction — unlike `askQuestion`
    // below (which can't wrap its DM in a DB transaction and instead reverts
    // on failure), there's nothing here that can't be made properly atomic.
    const saved = await this.dataSource.transaction(async (manager) => {
      listing.status = status;
      const savedListing = await manager.save(listing);
      if (statusChanged) {
        await manager.save(ListingModerationEvent, {
          listingId: savedListing.id,
          actorId,
          action: ListingModerationAction.StatusChanged,
          fromStatus: previousStatus,
          toStatus: status,
          reason: reason ?? null,
        });
      }
      return savedListing;
    });

    // Approval = a submitted listing going Live. Notify the submitter once, on
    // the transition into Live (never on a re-save of an already-live listing).
    // "Send back" (item #15) = any other real transition. An owner gets the
    // `ListingApproved` notification on approval, with no actor: the platform
    // is telling the owner about their own listing, deep-linked to the public
    // detail page via `slug`; a send-back reaches the owner as a best-effort DM
    // through the same cold-contact path `askQuestion` uses. A suggestion the
    // platform holds gets the matching `listing_suggestion_*` bell notification
    // for either (PRD-433), because `ListingApproved` says "your listing" and a
    // suggester holds nothing. Best-effort; a house-authored row has nobody to
    // tell.
    const recipientId = submitterIdOf(saved);
    const isGoingLive = status === ListingStatus.Live && !wasLive;
    const isSentBack = statusChanged && status !== ListingStatus.Live;
    if (recipientId && (isGoingLive || isSentBack)) {
      if (isSubmitterTheSuggester(saved)) {
        await this.notifySuggesterBestEffort(
          SUGGESTER_NOTIFICATION_FOR_STATUS[status],
          {
            ref: saved.ref,
            recipientId,
            name: saved.name,
            slug: saved.slug,
          },
          reason,
        );
      } else if (isGoingLive) {
        await this.notifyApprovedBestEffort(recipientId, saved.slug);
      } else {
        await this.notifySubmitterBestEffort(
          actorId,
          { ref: saved.ref, recipientId },
          this.statusChangeMessage(saved.name, status, reason),
        );
      }
    }
    return this.buildDTO(saved);
  }

  /**
   * SEC-144. Refuses a staff decision about a listing the actor has a stake
   * in: they own it, hold an active co-manager seat on it, or suggested it.
   * The shared `refuseSelfReview` helper answers the coded 403.
   */
  private async refuseListingStakeholder(
    listing: Listing,
    actorId: string,
    code: string,
    message: string,
  ): Promise<void> {
    const isActorCoManager = await this.coManagers.isActiveCoManager(
      listing.id,
      actorId,
    );
    refuseSelfReview(
      actorId,
      [
        listing.ownerId,
        listing.suggestedByUserId,
        isActorCoManager ? actorId : null,
      ],
      code,
      message,
    );
  }

  /** Composes the best-effort DM body for a moderator-initiated status
   * change (item #15). Kept tiny and file-local — there's no i18n layer on
   * the backend (copy lives in the frontend), so this is a plain functional
   * English sentence, mirroring `enqueueOwnerNotifyIfNeeded`'s inline
   * `detail` string precedent. Owners only: a suggester hears through
   * `notifySuggesterBestEffort` in their own language (PRD-433). */
  private statusChangeMessage(
    listingName: string,
    status: ListingStatus,
    reason: string | undefined,
  ): string {
    const subject = `Your listing "${listingName}"`;
    const base =
      status === ListingStatus.Question
        ? `${subject} needs more information before it can go live.`
        : `${subject} was sent back to review.`;
    return reason ? `${base} Reason: ${reason}` : base;
  }

  /** The DM a submitter receives when a moderator removes a listing, shared
   * by `removeByModerator` and `bulkRemove`. The reason is appended the same
   * way `statusChangeMessage` appends it. Owners only, like
   * `statusChangeMessage`. */
  private removalMessage(
    listingName: string,
    reason: string | undefined,
  ): string {
    const base = `Your listing "${listingName}" was removed from QueerPulse.`;
    return reason ? `${base} Reason: ${reason}` : base;
  }

  /** Best-effort DM to a listing's OWNER (item #15). It cannot block or
   * fail the caller's already-committed mutation. Shared by `setStatus`,
   * `bulkSetStatus`, `removeByModerator`, and `bulkRemove`. A suggestion the
   * platform holds never reaches here: its suggester gets
   * `notifySuggesterBestEffort` instead. */
  private async notifySubmitterBestEffort(
    actorId: string,
    target: { ref: string; recipientId: string },
    message: string,
  ): Promise<void> {
    try {
      await this.messaging.deliverEnquiry(actorId, target.recipientId, message);
    } catch (error) {
      this.logger.warn(
        `Failed to notify submitter for listing ${target.ref}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /**
   * PRD-433. Best-effort bell notification to the member who SUGGESTED a
   * listing the platform holds, in place of the DM the acting moderator's
   * personal account used to send. The copy lives in the frontend catalogs,
   * so the member reads it in their own language, and no moderator is named
   * (no actor, like `ListingApproved`). Shared by `setStatus`,
   * `bulkSetStatus`, `removeByModerator` and `bulkRemove`.
   *
   * The live row carries `listingSlug`, so it opens the public directory page.
   * The other three carry `listingRef` instead: none has a public page, and the
   * row opens the contact form prefilled for a correction to that ref, which is
   * also how a suggester answers "needs more information". The moderator's
   * `reason` rides along on those three, as the DM used to append it.
   *
   * `target.slug` is required on every call, so a live row can never be
   * written without its link.
   *
   * Never throws: the moderator's change has already committed by the time
   * this runs, and a failed write only logs. `askQuestion` writes the same
   * payload through `suggesterNotificationPayload` WITHOUT this guard,
   * because there the notification is the question itself.
   */
  private async notifySuggesterBestEffort(
    type: NotificationType,
    target: SuggesterNotificationTarget,
    reason?: string,
  ): Promise<void> {
    const payload = suggesterNotificationPayload(type, target, reason);
    try {
      await this.notifications.create(target.recipientId, type, payload);
    } catch (error) {
      this.logger.warn(
        `Failed to notify suggester for listing ${target.ref}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /** Best-effort "your listing is now live" approval notification. Shared by
   * `setStatus` (single) and `bulkSetStatus` (bulk) so a bulk approval
   * creates the same persisted notification a single approval does — no DM
   * here (mirrors `setStatus`'s branching: Live gets this notification
   * instead of the `notifySubmitterBestEffort` DM, never both). Never
   * throws — the status change has already committed by the time this
   * runs. */
  private async notifyApprovedBestEffort(
    ownerId: string,
    listingSlug: string,
  ): Promise<void> {
    try {
      await this.notifications.create(
        ownerId,
        NotificationType.ListingApproved,
        { source: 'listing', listingSlug },
      );
    } catch {
      // Intentionally ignored — the status change already committed.
    }
  }

  // Moderator/admin-only (`ListingsController.askQuestion`'s `RolesGuard`
  // gate). Delivers the moderator's question to the listing's submitter, then
  // moves the listing to `question` status. An OWNER gets it as a DM (reusing
  // `deliverEnquiry`, the cold-contact path that does NOT require an accepted
  // connection); the DM itself raises the standard new-message notification +
  // push. A SUGGESTER on a listing the platform holds gets it as a
  // `listing_suggestion_needs_info` bell notification with the question on its
  // `reason` field (PRD-433), in their own language and from no staff account;
  // the row opens the contact form prefilled for that listing, which is how
  // they answer. That write is the question itself, so it is NOT best-effort:
  // it reverts and throws exactly as a failed DM does.
  //
  // The DM and the status transition can't share one DB transaction (the DM is
  // written through `MessagingService`'s own repositories, and a posted message
  // isn't rollback-able), so we make them atomic-in-effect instead: persist the
  // status first, then send the DM as the last step, and revert the status if
  // the send throws. That way a moderator retry after a failure can never send
  // a duplicate DM, and the listing is never left in `question` with no
  // question actually delivered.
  async askQuestion(
    ref: string,
    moderatorUserId: string,
    body: string,
  ): Promise<ListingDTO> {
    const listing = await this.loadOr404(ref);
    // The owner, or on a suggestion the platform holds, its suggester.
    const submitterId = submitterIdOf(listing);
    if (!submitterId) {
      throw new BadRequestException('This listing has no submitter to contact');
    }

    const previousStatus = listing.status;
    listing.status = ListingStatus.Question;
    const saved = await this.listings.save(listing);

    try {
      if (isSubmitterTheSuggester(saved)) {
        await this.notifications.create(
          submitterId,
          NotificationType.ListingSuggestionNeedsInfo,
          suggesterNotificationPayload(
            NotificationType.ListingSuggestionNeedsInfo,
            {
              ref: saved.ref,
              recipientId: submitterId,
              name: saved.name,
              slug: saved.slug,
            },
            body,
          ),
        );
      } else {
        // A block either way stops delivery (SEC-19): a block the owner placed
        // answers 404 "Member not found", and the moderator's own block of
        // the owner answers 409 UNBLOCK_TO_CONTACT. A moderator who somehow
        // owns the listing gets a BadRequest. Each is surfaced to the FE as a
        // specific reason. Sent last so nothing can fail after it and strand a
        // duplicate.
        await this.messaging.deliverEnquiry(moderatorUserId, submitterId, body);
      }
    } catch (error) {
      // Delivery failed: undo the status change so the state stays
      // consistent and a retry starts clean.
      saved.status = previousStatus;
      await this.listings.save(saved);
      throw error;
    }

    // Q&A thread row (item #17) + audit event (item #16). Written AFTER the
    // DM or suggester notification succeeds, same ordering rationale as the
    // delivery itself: nothing below can fail and strand a duplicate
    // question. A delivery that succeeds followed by a failure here would
    // leave the question sent without its queryable record: a narrow,
    // accepted window (mirrors the best-effort posture every other secondary
    // write in this service takes).
    await this.questions.save(
      this.questions.create({
        listingId: saved.id,
        askedBy: moderatorUserId,
        body,
      }),
    );
    await this.moderationEvents.save({
      listingId: saved.id,
      actorId: moderatorUserId,
      action: ListingModerationAction.QuestionAsked,
      fromStatus: previousStatus,
      toStatus: ListingStatus.Question,
      reason: null,
    });

    return this.buildDTO(saved);
  }

  /**
   * OWNER ONLY, and it stays on `loadOwnedOr404` deliberately — the one route
   * a reader might expect co-managers to reach and they do not.
   *
   * This is the moderator's private compliance thread from review time, and
   * `askQuestion` delivers each one as a DM to `listing.ownerId` personally.
   * The questions are the vetting
   * questions: who are you to this business, what is your evidence for the
   * badge. Answering them is the accountable owner speaking for themselves to a
   * moderator, and it is the closest thing on this controller to "anything
   * touching ownership".
   *
   * A co-manager is not left in the dark. `GET /listings/:ref/pending` is
   * co-manager-allowed and shows every unanswered moderator question, so they
   * can see one is waiting and tell the owner; what they cannot do is answer as
   * them.
   *
   * Mirrors `replyToReview`'s ownership + scoping shape (the question is looked
   * up scoped to this listing, so an answer can't be attached to a different
   * owner's listing via a guessed id).
   */
  async answerQuestion(
    ref: string,
    questionId: string,
    userId: string,
    answer: string,
  ): Promise<ListingQuestionDTO> {
    const listing = await this.loadOwnedOr404(ref, userId);

    const question = await this.questions.findOne({
      where: { id: questionId, listingId: listing.id },
    });
    if (!question) {
      throw new NotFoundException('Question not found');
    }

    question.answer = answer;
    question.answeredAt = new Date();
    const saved = await this.questions.save(question);

    await this.moderationEvents.save({
      listingId: listing.id,
      actorId: userId,
      action: ListingModerationAction.Answered,
      fromStatus: null,
      toStatus: null,
      reason: null,
    });

    // Narrowed `select` mirrors `replyToReview`'s identical precedent —
    // only the columns `toMemberRef` actually reads.
    const asker = saved.askedBy
      ? await this.profiles.findOne({
          where: { userId: saved.askedBy },
          select: {
            slug: true,
            firstName: true,
            lastName: true,
            avatarUrl: true,
          },
        })
      : null;
    return toListingQuestionDTO(saved, toMemberRef(asker));
  }
  /**
   * Moderator/admin-only (`ListingsController.getHistory`'s `RolesGuard`
   * gate): a listing's full moderation audit trail (item #16) and Q&A thread
   * (item #17), both newest-first — feeds the admin drawer's history panel.
   * Resolves every distinct actor/asker in one batched `MemberLookup` call
   * rather than N+1 profile reads.
   */
  async getListingHistory(ref: string): Promise<ListingHistoryDTO> {
    const listing = await this.loadOr404(ref);

    const [events, questions] = await Promise.all([
      this.moderationEvents.find({
        where: { listingId: listing.id },
        order: { createdAt: 'DESC' },
      }),
      this.questions.find({
        where: { listingId: listing.id },
        order: { createdAt: 'DESC' },
      }),
    ]);

    const actorIds = events
      .map((event) => event.actorId)
      .filter((id): id is string => Boolean(id));
    const askerIds = questions
      .map((question) => question.askedBy)
      .filter((id): id is string => Boolean(id));
    const refs = await new MemberLookup(this.profiles).byUserIds(
      [...actorIds, ...askerIds],
      { inactive: 'include' },
    );

    const eventDTOs: ListingModerationEventDTO[] = events.map((event) =>
      toListingModerationEventDTO(
        event,
        event.actorId ? (refs.get(event.actorId) ?? null) : null,
      ),
    );
    const questionDTOs: ListingQuestionDTO[] = questions.map((question) =>
      toListingQuestionDTO(
        question,
        question.askedBy ? (refs.get(question.askedBy) ?? null) : null,
      ),
    );

    return toListingHistoryDTO(eventDTOs, questionDTOs);
  }

  /**
   * C3, the OWNER's own view of the same audit trail `getListingHistory`
   * serves moderators (`GET /listings/:ref/history`). Gated through
   * `loadOwnedOrCoManagedOr404`, the same gate as `get`/`update`, so a ref
   * the caller neither owns nor co-manages 404s exactly like a non-existent
   * one.
   *
   * What they see is deliberately narrower than what a moderator sees, and the
   * narrowing lives in `owner-listing-history.dto.ts` rather than here so it
   * cannot be forgotten by a caller. In short:
   *
   *  - `actor` names a person only on a team action (`LISTING_TEAM_ACTIONS`)
   *    taken after the listing's latest `ownership_transferred` event by a
   *    member of the listing's team: its current owner, or anyone whose
   *    accepted co-manager seat is still live or ended after that transfer
   *    (a seat the transfer itself revoked stays with the previous team). A
   *    staff action reads as `moderation`, and so does a team action by
   *    anyone outside the team (an admin revoking a seat writes
   *    `co_manager_removed` in their own name). A team action from before the
   *    latest transfer reads as `previous_team` and loses its `reason`, so a
   *    claimant who wins the listing never learns from the event rows who ran
   *    it before them. `resolveOwnerHistoryActor` holds the rule.
   *  - only `reason` text the platform composed. Read
   *    `OWNER_VISIBLE_MODERATION_REASON_ACTIONS`'s doc comment for the full
   *    rule and why each excluded action is excluded.
   *  - `hasModeratorNote` only where the note was DM'd to the owner
   *    (`isModeratorNoteSentToOwner`).
   *  - only the Q&A questions asked strictly after the latest transfer, since
   *    a previous owner's answers routinely name them.
   *
   * Profiles are resolved in one batched `MemberLookup` call for the actors of
   * this page's `team` rows only. Staff, outside and previous-team actor ids
   * are never looked up, so their identity is never loaded into this
   * response's scope.
   *
   * Pagination: `events` grows without bound (every owner edit adds a row), so
   * it is page-paginated newest-first with `PAGE_SIZE` via a plain
   * `findAndCount` on one table with no join. The latest transfer and the
   * team's member ids are read across the whole listing, so a transfer on
   * another page still governs the rows on this one. The Q&A thread on a
   * single listing is short, so it comes back whole under
   * `DEFAULT_LIST_LIMIT`, matching how the admin endpoint returns it. It is
   * read in a second step beside the profile lookup, because its transfer
   * boundary is only known once the first reads land.
   */
  async getOwnerListingHistory(
    ref: string,
    userId: string,
    page?: number,
  ): Promise<OwnerListingHistoryDTO> {
    // CO-MANAGER-ALLOWED. Someone editing a live listing has to be able to see
    // what has already happened to it, including the `owner_edited` rows their
    // own edits write. Nothing in this response needs redacting for them. The
    // only people it names are members of the current team era, the same
    // people the roster and the co-manager audit rows already name. The only
    // `reason` strings it forwards are platform-composed (see
    // `OWNER_VISIBLE_MODERATION_REASON_ACTIONS`): field LABELS on an owner
    // edit or an applied suggestion, member names on a roster change, and
    // fixed sentences, so an owner's personal details stay out of every
    // change note.
    const { listing } = await this.loadOwnedOrCoManagedOr404(ref, userId);
    const currentPage = normalizePage(page);

    const [[events, totalEvents], latestTransfer, acceptedSeats] =
      await Promise.all([
        this.moderationEvents.findAndCount({
          where: { listingId: listing.id },
          order: { createdAt: 'DESC' },
          skip: (currentPage - 1) * PAGE_SIZE,
          take: PAGE_SIZE,
        }),
        this.moderationEvents.findOne({
          where: {
            listingId: listing.id,
            action: ListingModerationAction.OwnershipTransferred,
          },
          order: { createdAt: 'DESC' },
          select: { createdAt: true },
        }),
        // Everyone who has held an ACCEPTED seat, live or since ended.
        // `acceptedAt` is set on accept, kept when the seat ends, and cleared
        // on a decline or a re-invite, so it marks exactly the seats that once
        // granted access. One row per member per listing, so the read is
        // bounded by the listing's own roster history.
        this.dataSource.getRepository(ListingCoManager).find({
          where: { listingId: listing.id, acceptedAt: Not(IsNull()) },
          select: { userId: true, endedAt: true },
        }),
      ]);
    const latestTransferAt = latestTransfer?.createdAt ?? null;
    // A seat counts toward the current team when it is still live, or when it
    // ended strictly after the latest transfer. A seat that ended at or before
    // it (the transfer itself revokes the previous owner's appointees) belongs
    // to the previous team, so a later action by that member names no one.
    const currentTeamSeats = acceptedSeats.filter(
      (seat) =>
        latestTransferAt === null ||
        seat.endedAt === null ||
        seat.endedAt.getTime() > latestTransferAt.getTime(),
    );
    const teamMemberIds: ReadonlySet<string> = new Set(
      [listing.ownerId, ...currentTeamSeats.map((seat) => seat.userId)].filter(
        (memberId): memberId is string => Boolean(memberId),
      ),
    );

    // Resolving against an empty map first reuses the one rule to find the
    // rows that will name someone, so only their actors are looked up.
    const teamActorIds = events
      .filter(
        (event) =>
          resolveOwnerHistoryActor(
            event,
            latestTransferAt,
            teamMemberIds,
            new Map(),
          ).kind === 'team',
      )
      .map((event) => event.actorId)
      .filter((actorId): actorId is string => Boolean(actorId));
    const [membersByUserId, questions] = await Promise.all([
      new MemberLookup(this.profiles).byUserIds(teamActorIds),
      // The thread from before the latest transfer stays with the previous
      // team: its answers are free text that routinely names who wrote them.
      this.questions.find({
        where:
          latestTransferAt === null
            ? { listingId: listing.id }
            : { listingId: listing.id, createdAt: MoreThan(latestTransferAt) },
        order: { createdAt: 'DESC' },
        take: DEFAULT_LIST_LIMIT,
      }),
    ]);

    return toOwnerListingHistoryDTO(
      events.map((event) =>
        toOwnerListingModerationEventDTO(
          event,
          resolveOwnerHistoryActor(
            event,
            latestTransferAt,
            teamMemberIds,
            membersByUserId,
          ),
        ),
      ),
      questions.map(toOwnerListingQuestionDTO),
      totalEvents,
      currentPage,
      PAGE_SIZE,
    );
  }

  // Moderator/admin-only (`ListingsController.setSafeSpace`'s `RolesGuard`
  // gate). Setting `status: none` clears every safe-space column back to its
  // entity default; any other status applies only the fields present on the
  // body (mirrors `applyUpdate`'s conditional-assign idiom). `removed`
  // composes `safeSpaceRemoval` from the admin UI's `reason` field, preserving
  // whatever richer sub-fields a seed already populated.
  async setSafeSpace(
    ref: string,
    dto: UpdateSafeSpaceDto,
    // A real `moderator`/`admin` account tier, rather than the additive
    // `directory_moderator` grant this endpoint also admits. Only the former
    // may waive the published independent-visit bar; see the same narrowing on
    // `SafeSpaceNominationsService.decide`.
    isPlatformStaff = false,
  ): Promise<ListingDTO> {
    const listing = await this.loadOr404(ref);

    // The independent-visit bar, on the SECOND door to a badge. The reviewed
    // path (`SafeSpaceNominationsService.decide`) enforces the same rule; this
    // endpoint is the direct mark the console keeps for a listing with no
    // nomination to hang it on. Gating only the reviewed path would have left
    // the published three-visit guarantee with an unguarded bypass sitting
    // beside it in the same console.
    //
    // Only a move INTO `verified` is gated. Clearing, removing and editing the
    // sub-fields of a badge that already stands are untouched, and re-saving a
    // listing that is already verified does not re-litigate its award.
    const isBecomingVerified =
      dto.status === SafeSpaceStatus.Verified &&
      listing.safeSpaceStatus !== SafeSpaceStatus.Verified;
    if (isBecomingVerified) {
      const tally = await this.safeSpaceVisits.tallyForListing(listing.id);
      const belowVisitBarReason = dto.belowVisitBarReason?.trim();
      if (!tally.hasMetVisitBar && belowVisitBarReason && !isPlatformStaff) {
        throw new ForbiddenException({
          statusCode: 403,
          error: 'Forbidden',
          code: SAFE_SPACE_VISIT_BAR_OVERRIDE_FORBIDDEN_CODE,
          independentVisitCount: tally.independentVisitCount,
          requiredVisitCount: tally.requiredVisitCount,
          message:
            'Badging below the independent-visit bar is limited to platform ' +
            'moderators and admins. Ask one of them to take this decision.',
        });
      }
      if (!tally.hasMetVisitBar && !belowVisitBarReason) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          code: SAFE_SPACE_VISIT_BAR_NOT_MET_CODE,
          independentVisitCount: tally.independentVisitCount,
          requiredVisitCount: tally.requiredVisitCount,
          notIndependentVouchCount: tally.notIndependentVouchCount,
          message:
            `This listing has ${tally.independentVisitCount} of ` +
            `${tally.requiredVisitCount} independent member visits. Badging ` +
            'below the bar needs a written reason, and the reviewed ' +
            'nomination queue is the better route where there is one.',
        });
      }
    }

    listing.safeSpaceStatus = dto.status;

    if (dto.status === SafeSpaceStatus.None) {
      listing.safeSpaceTier = null;
      listing.safeSpaceVerifier = '';
      listing.safeSpaceReVerifiedAt = null;
      listing.safeSpaceSub = '';
      listing.safeSpacePromises = [];
      listing.safeSpaceVouches = [];
      listing.safeSpaceRemoval = null;
    } else {
      if (dto.tier !== undefined) listing.safeSpaceTier = dto.tier;
      if (dto.verifier !== undefined) listing.safeSpaceVerifier = dto.verifier;
      if (dto.reVerifiedAt !== undefined)
        listing.safeSpaceReVerifiedAt = dto.reVerifiedAt;
      if (dto.sub !== undefined) listing.safeSpaceSub = dto.sub;
      if (dto.promises !== undefined) listing.safeSpacePromises = dto.promises;
      if (dto.vouches !== undefined) listing.safeSpaceVouches = dto.vouches;

      if (dto.status === SafeSpaceStatus.Removed) {
        listing.safeSpaceRemoval = {
          reason: dto.reason ?? listing.safeSpaceRemoval?.reason ?? '',
          removedDate: listing.safeSpaceRemoval?.removedDate ?? '',
          listedSince: listing.safeSpaceRemoval?.listedSince ?? '',
          flags: listing.safeSpaceRemoval?.flags ?? 0,
          reasonLong: listing.safeSpaceRemoval?.reasonLong ?? [],
          timeline: listing.safeSpaceRemoval?.timeline ?? [],
          whatNow: listing.safeSpaceRemoval?.whatNow ?? '',
        };
      }
    }

    const saved = await this.listings.save(listing);
    return this.buildDTO(saved);
  }

  /**
   * Moderator/admin-only (`AdminListingsController`'s class-level
   * `RolesGuard`). Grants or withdraws the queer-owned badge AND records the
   * evidence behind it, the way `setSafeSpace` records the evidence behind the
   * badge beside it.
   *
   * Every provenance field is filled on a grant, never left blank. A moderator
   * who sends only `{ verified: true }` still produces a badge that names them
   * as the verifier, is dated today, and expires on a real date, because a
   * badge nobody can trace back is precisely the thing this replaced: two
   * badges sitting side by side, looking equally authoritative, backed by very
   * different evidence.
   *
   * Withdrawing (`verified: false`) clears the provenance columns, mirroring
   * `setSafeSpace(none)`. That is deliberately different from EXPIRY, which
   * keeps every column exactly where it is and only stops the badge reading as
   * verified: a moderator saying "this was wrong" and a calendar saying "this
   * needs looking at again" are not the same event.
   */
  async setQueerOwnedVerified(
    ref: string,
    actorId: string,
    dto: UpdateQueerOwnedVerifiedDto,
  ): Promise<ListingDTO> {
    const listing = await this.loadOr404(ref);
    // SEC-144. The badge is a second person's confirmation, so whoever owns,
    // co-manages or suggested the listing neither grants nor withdraws it.
    await this.refuseListingStakeholder(
      listing,
      actorId,
      LISTING_ERROR_CODE.LISTING_BADGE_SELF_REVIEW,
      'You run or suggested this listing, so another reviewer has to decide its queer-owned badge.',
    );
    listing.queerOwnedVerified = dto.verified;

    if (!dto.verified) {
      clearQueerOwnedProvenance(listing);
    } else {
      const reVerifiedAt = dto.reVerifiedAt ?? isoDateToday();
      listing.queerOwnedVerifier =
        dto.verifier?.trim() || (await this.resolveVerifierName(actorId));
      listing.queerOwnedReVerifiedAt = reVerifiedAt;
      if (dto.basis !== undefined) listing.queerOwnedBasis = dto.basis;
      listing.queerOwnedExpiresAt =
        dto.expiresAt ??
        addMonthsToIsoDate(
          reVerifiedAt,
          QUEER_OWNED_VERIFICATION_VALIDITY_MONTHS,
        );
    }

    const saved = await this.listings.save(listing);
    return this.buildDTO(saved);
  }

  /**
   * The acting moderator's own name, used as the verifier when they did not
   * type one. Falls back to the team label when their profile cannot be
   * resolved, so the column is never left empty on a live grant.
   */
  private async resolveVerifierName(actorId: string): Promise<string> {
    const refs = await new MemberLookup(this.profiles).byUserIds([actorId]);
    const actor = refs.get(actorId);
    const actorName = actor
      ? `${actor.firstName} ${actor.lastName}`.trim()
      : '';
    return actorName || DEFAULT_QUEER_OWNED_VERIFIER;
  }

  /**
   * Owner-only (`loadOwnedOr404`, the same gate as `update`/`remove`): pause
   * or resume the listing's appearance in the directory.
   *
   * Distinct from `setOperatingState`, and the two are deliberately not folded
   * together. That one reports on the BUSINESS (is it trading); this one
   * reports on the LISTING (is the owner showing it). A hidden listing keeps
   * its reviews, photos, badges and moderation history untouched, and unhiding
   * restores it whole, which is the point: owners were deleting listings to
   * get a pause, and a delete takes the reviews with it.
   *
   * Nothing here touches `status`: hiding a listing moves no moderation state
   * and does not send it back for re-review. The transition does add a
   * `directory_paused` or `directory_resumed` row to the listing's history,
   * naming the member who made it.
   */
  async setDirectoryVisibility(
    ref: string,
    userId: string,
    dto: UpdateListingVisibilityDto,
  ): Promise<ManagedListingDTO> {
    // CO-MANAGER-ALLOWED: pause or resume the listing's appearance in the
    // directory. Reversible by anyone who can reach this route, and it destroys
    // nothing — a paused listing keeps every review, photo and badge — which is
    // what separates it from `remove` two methods up.
    //
    // `listings.visibility` is NOT this. That column is the owner's own
    // identity-disclosure choice and is one of the eight owner-personal fields
    // a co-manager can neither read nor write. Two unrelated meanings of one
    // word, and this comment is here so the two never get merged.
    const { listing, isOwner } = await this.loadOwnedOrCoManagedOr404(
      ref,
      userId,
    );

    if (listing.isHiddenByOwner !== dto.isHiddenByOwner) {
      listing.isHiddenByOwner = dto.isHiddenByOwner;
      // Stamped only on the transition, so "hidden since 4 March" survives a
      // repeated PATCH of the same value, and cleared on the way back so a
      // shown listing carries no stale hidden-since date.
      listing.ownerHiddenAt = dto.isHiddenByOwner ? new Date() : null;
      // The listing save and its history row run in one transaction, the same
      // shape `update` uses for `owner_edited`. The row records which member
      // paused or resumed the listing for the owner-facing history; like the
      // save itself it moves no moderation state, so `fromStatus`/`toStatus`
      // stay null.
      await this.dataSource.transaction(async (manager) => {
        await manager.save(listing);
        await manager.save(ListingModerationEvent, {
          listingId: listing.id,
          actorId: userId,
          action: dto.isHiddenByOwner
            ? ListingModerationAction.DirectoryPaused
            : ListingModerationAction.DirectoryResumed,
          fromStatus: null,
          toStatus: null,
          reason: null,
          changedFields: null,
        });
      });
    }

    return this.buildManagedDTO(listing, isOwner);
  }

  /**
   * CO-MANAGER-ALLOWED (`PATCH /listings/:ref/photo-framing`): save where the
   * photos of a live listing sit inside their frames. The owner and every
   * active co-manager may reposition, the same team `update` admits, because
   * framing is part of looking after the listing's page.
   *
   * This route draws its own 404/403 line, and the shared
   * `loadOwnedOrCoManagedOr404` stays as it is. A member outside the team gets
   * 403 `LISTING_NOT_MANAGER` only on a listing the directory shows. That split
   * is safe because every member can already open a shown listing's page, so
   * the 403 confirms nothing they could not see for themselves. A listing in
   * review or paused by its team is hidden from members, and there the answer
   * stays the 404 `LISTING_NOT_FOUND`, so refs (a monotonic sequence) still
   * cannot be enumerated through this route.
   *
   * The access check reads the row unlocked and finishes before the save
   * opens its transaction. The seat lookup runs on a pooled connection of its
   * own, so holding the transaction's connection and row lock across it would
   * let a burst of these requests drain the pool, and a member outside the
   * team is refused before any row lock is taken.
   */
  async updatePhotoFraming(
    ref: string,
    userId: string,
    dto: UpdateListingPhotoFramingDto,
  ): Promise<ListingPhotoFramingResult> {
    const listing = await this.listings.findOne({ where: { ref } });
    if (!listing) throw photoFramingListingNotFound();

    // The ownership test is a plain comparison against the row already
    // loaded, so the owner's own save never pays for the seat lookup.
    const isOwner = listing.ownerId === userId;
    if (
      !isOwner &&
      !(await this.coManagers.isActiveCoManager(listing.id, userId))
    ) {
      if (isListingShownInDirectory(listing)) {
        throw new ForbiddenException({
          message:
            'Only the owner or an active co-manager of this listing can reposition its photos.',
          code: 'LISTING_NOT_MANAGER',
        });
      }
      throw photoFramingListingNotFound();
    }

    return this.savePhotoFraming(
      ref,
      userId,
      dto,
      ListingModerationAction.OwnerEdited,
    );
  }

  /**
   * ADMIN (`PATCH /admin/listings/:ref/photo-framing`): save where the photos
   * of a live listing sit inside their frames, on a listing somebody owns as
   * well as on one the platform holds.
   *
   * This is the one field staff may change on a listing that has an owner. A
   * reposition only alters how a photo the team chose sits in its frame on the
   * page; every word, photo and fact the team wrote keeps its stored value.
   * `adminUpdate` keeps refusing everything else with `LISTING_HAS_OWNER`.
   * Every save leaves a `staff_edited` row with the admin as its actor, so the
   * team reading its history can see who moved their photos.
   */
  async adminUpdatePhotoFraming(
    ref: string,
    staffUserId: string,
    dto: UpdateListingPhotoFramingDto,
  ): Promise<ListingPhotoFramingResult> {
    // The admin role on the route is the whole gate, so every listing that
    // exists is open to the reposition and the save runs with no check first.
    return this.savePhotoFraming(
      ref,
      staffUserId,
      dto,
      ListingModerationAction.StaffEdited,
    );
  }

  /**
   * The framing write both routes share.
   *
   * The listing row is locked from the read to the write, so two framing
   * saves landing together apply one after the other, each to the gallery the
   * other committed. Each caller runs its access check before calling this,
   * so the live check below only ever answers someone the route admits, and
   * a member outside the team learns nothing about a hidden listing's state.
   * The transaction reaches for no other pooled connection while it holds the
   * lock. The locked read checks existence again, since the row can be
   * removed between the caller's check and the lock.
   *
   * It writes the `photo_gallery` column alone, through a targeted update, and
   * skips these side effects of `applyListingEdit` on purpose:
   *
   * - `status`: a reposition moves no moderation state.
   * - `detailsConfirmedAt`: moving a photo inside its frame vouches for none of
   *   the listing's details.
   * - the queer-owned badge: framing changes nothing about who the business is.
   * - the legacy `photos`/`alt` mirror: framing has no slot there.
   * - orphan cleanup: the gallery holds the same images before and after.
   *
   * A save that leaves the gallery exactly as stored writes nothing, history
   * included, and answers with the current gallery.
   */
  private async savePhotoFraming(
    ref: string,
    actorId: string,
    dto: UpdateListingPhotoFramingDto,
    auditAction:
      ListingModerationAction.OwnerEdited | ListingModerationAction.StaffEdited,
  ): Promise<ListingPhotoFramingResult> {
    const { listing, nextGallery } = await this.dataSource.transaction(
      async (manager) => {
        const lockedListing = await manager.getRepository(Listing).findOne({
          where: { ref },
          lock: { mode: 'pessimistic_write' },
        });
        if (!lockedListing) throw photoFramingListingNotFound();

        if (lockedListing.status !== ListingStatus.Live) {
          throw new ConflictException({
            message:
              'This listing is not live in the directory, so its photos cannot be repositioned.',
            code: 'LISTING_NOT_LIVE',
          });
        }
        if (lockedListing.isHiddenByOwner) {
          throw new ConflictException({
            message:
              'This listing is paused in the directory, so its photos cannot be repositioned.',
            code: 'LISTING_NOT_LIVE',
          });
        }

        const currentGallery = lockedListing.photoGallery ?? [];
        const { gallery: framedGallery, unmatchedImages } =
          galleryWithFramingPatch(
            currentGallery,
            dto.photos.map((entry) => ({
              image: photoFramingImageReference(entry.image),
              framing: entry.framing,
            })),
          );
        // The service half of `SHARED_UPLOAD_HANDLERS`: the interceptor lets a
        // key somebody else uploaded through on this route, and this check is
        // what limits that to keys the gallery already holds. It also refuses
        // a save made against a gallery that has since lost the photo, and
        // writes nothing for the photos that did match.
        if (unmatchedImages.length > 0) {
          throw new BadRequestException({
            message:
              'A photo in this save is no longer in the listing gallery. Nothing was saved.',
            code: 'PHOTO_NOT_IN_GALLERY',
          });
        }

        // Compared through `canonicalJson`, because jsonb hands the stored
        // framing back with its keys in its own order.
        if (canonicalJson(framedGallery) === canonicalJson(currentGallery)) {
          return { listing: lockedListing, nextGallery: currentGallery };
        }

        await manager.update(
          Listing,
          { id: lockedListing.id },
          { photoGallery: framedGallery },
        );
        await manager.save(ListingModerationEvent, {
          listingId: lockedListing.id,
          actorId,
          action: auditAction,
          fromStatus: null,
          toStatus: null,
          reason:
            auditAction === ListingModerationAction.StaffEdited
              ? describeStaffEdit(['photoFraming'], false)
              : describeOwnerEdit(['photoFraming'], false),
          changedFields: ['photoFraming'],
        });
        return { listing: lockedListing, nextGallery: framedGallery };
      },
    );

    listing.photoGallery = nextGallery;
    const crops = await this.mediaCropService.getMany(
      galleryImageReferences(nextGallery),
    );
    // The framing echo is the owner/editor wire, whose form re-sends each key.
    return { photoGallery: toGalleryView(listing, crops, 'storage-key') };
  }

  /**
   * Moderator/admin-only: every live listing plus its current safe-space
   * status, for the admin toggle UI's candidate picker.
   *
   * Each row now carries its independent-visit tally. Two things need it. A
   * moderator about to badge a listing directly should see the count BEFORE
   * they act rather than discover it in a 400, and a badge that already stands
   * below the bar has to be visible SOMEWHERE: enforcement only binds new
   * awards, so legacy badges granted before the bar was enforced would
   * otherwise be invisible to everyone. They are reported here rather than
   * revoked, because auto-revoking a safe-space badge removes a place people
   * rely on, on the strength of a count that may only reflect vouches never
   * having been filed.
   *
   * The tally is batched (`tallyForListings` is three queries whatever the page
   * size), so this stays two round trips rather than one per listing.
   */
  async listSafeSpaceCandidates(): Promise<
    {
      ref: string;
      slug: string;
      name: string;
      hood: string;
      safeSpaceStatus: SafeSpaceStatus;
      visits: {
        independentVisitCount: number;
        requiredVisitCount: number;
        hasMetVisitBar: boolean;
      };
    }[]
  > {
    const liveListings = await this.listings.find({
      where: { status: ListingStatus.Live },
      order: { name: 'ASC' },
      // Bounded like the public directory lists — the candidate picker is a
      // whole-array (unpaginated) response, so cap it so it can never dump the
      // entire live-listings table.
      take: DEFAULT_LIST_LIMIT,
    });
    // No nominator is passed: this endpoint has no nomination in hand, so the
    // tally excludes owners and co-managers but cannot also exclude a
    // nominator. That can only ever OVERSTATE the count, never understate it,
    // so a listing this reports as under the bar is genuinely under it.
    const tallies = await this.safeSpaceVisits.tallyForListings(
      new Map(liveListings.map((listing) => [listing.id, null])),
    );
    return liveListings.map((listing) => {
      const tally = tallies.get(listing.id);
      return {
        ref: listing.ref,
        slug: listing.slug,
        name: listing.name,
        hood: listing.hood,
        safeSpaceStatus: listing.safeSpaceStatus,
        visits: {
          independentVisitCount: tally?.independentVisitCount ?? 0,
          requiredVisitCount:
            tally?.requiredVisitCount ?? SAFE_SPACE_REQUIRED_INDEPENDENT_VISITS,
          hasMetVisitBar: tally?.hasMetVisitBar ?? false,
        },
      };
    });
  }

  // --- internals ---

  /**
   * Every image reference a listing holds.
   *
   * This drives delete-on-replace: `update` diffs the set before the merge
   * against the set after it and deletes the difference from the bucket, so a
   * shape this function cannot see leaks replaced photos forever. It therefore
   * reads BOTH the ordered `photoGallery` (the source of truth) and the legacy
   * `photos`/`alt` mirror, so a row written before the backfill is still
   * cleaned up correctly. Shop item photos count as well, so a photo moved
   * from the gallery into a shop item survives the edit, and a removed
   * listing's shop photos are cleaned up with it. The cover counts too, so a
   * replaced cover is deleted and a key moved between the cover and the
   * gallery survives.
   *
   * Non-key values (external URLs, alt strings that were never keys) are
   * collected too and simply no-op at delete time —
   * `StorageService.deleteObjectByReference` filters them — so callers can diff
   * or delete the raw list without pre-filtering.
   */
  private collectListingImageKeys(listing: Listing): string[] {
    const keys: string[] = [
      ...galleryImageReferences(listing.photoGallery),
      ...coverImageReferences(listing.coverPhoto),
      ...shopItemImageReferences(listing.shopItems),
    ];
    for (const set of [listing.photos, listing.alt]) {
      if (!set) continue;
      for (const value of [set.wide, set.d1, set.d2, set.vibe]) {
        if (value) keys.push(value);
      }
    }
    return keys;
  }

  /**
   * Best-effort, post-commit delete of a set of now-orphaned photo objects. One
   * failed object is logged and skipped, never rethrown — the DB mutation that
   * dropped the reference has already committed, and a stranded object is a
   * storage-cost issue, never a correctness one.
   *
   * SEC-160: a stored photo of another kind (an avatar, a story cover) predates
   * copy on write and is the member's own library photo, which may still show
   * elsewhere, so it is left in place for the orphan sweep. The references
   * arrive without their slot, so a key is deleted only when every listing
   * slot kind (photo, cover, menu) would keep it as its own.
   *
   * ENG-743: a key of a listing kind can still be a library photo the member
   * shows on another listing, a review or a forum post, so only the keys the
   * reference check finds nothing else holding are deleted. When that check
   * cannot run, every photo stays (`replacedPhotosSafeToDelete` fails safe).
   */
  private async deleteOrphanedObjects(
    references: string[],
    context: string,
  ): Promise<void> {
    const listingSlotOwnReferences = references.filter((reference) =>
      LISTING_SLOT_PHOTO_KINDS.every(
        (slotKind) =>
          planSlotPhotoAdoption(reference, slotKind).action === 'keep',
      ),
    );
    if (listingSlotOwnReferences.length === 0) return;
    let deletableReferences: string[];
    try {
      deletableReferences = await this.slotPhotoKeys.replacedPhotosSafeToDelete(
        listingSlotOwnReferences,
      );
    } catch (error) {
      this.logger.warn(
        `Kept the replaced photos of ${context}: the reference check failed (${
          error instanceof Error ? error.name : typeof error
        })`,
      );
      return;
    }
    for (const reference of deletableReferences) {
      try {
        await this.storage.deleteObjectByReference(reference);
      } catch (error) {
        this.logger.warn(
          `Failed to delete orphaned object for ${context}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
  }

  private async loadOr404(ref: string): Promise<Listing> {
    const listing = await this.listings.findOne({ where: { ref } });
    if (!listing) {
      throw new NotFoundException('Listing not found');
    }
    return listing;
  }

  /**
   * Owner-scoped load: folds ownership into the query so a valid `ref` owned by
   * someone else 404s exactly like a non-existent one, instead of loading it and
   * then 403-ing. Refs are a monotonic sequence (`QPL-<year>-NNNN`), so a
   * 403-vs-404 split would be an existence oracle a member could enumerate. Use
   * this for every owner-management read/update/remove path; keep `loadOr404`
   * only where a non-owner is legitimately allowed to load (public detail /
   * moderator paths).
   */
  private async loadOwnedOr404(ref: string, userId: string): Promise<Listing> {
    const listing = await this.listings.findOne({
      where: { ref, ownerId: userId },
    });
    if (!listing) {
      throw new NotFoundException('Listing not found');
    }
    return listing;
  }

  /**
   * The SECOND management gate: the caller owns this listing OR holds an active
   * co-manager seat on it.
   *
   * Named at full length on purpose. It sits one screen from `loadOwnedOr404`
   * and the two differ by exactly who gets in, so the call site has to say
   * which one it is without anybody opening this file. `loadOwnedOr404` stays
   * on the owner-only acts: deleting the listing, anything touching ownership,
   * and the moderator Q&A thread. Everything a person does to run the business
   * day to day comes through here.
   *
   * Returns `isOwner` alongside the listing rather than just the listing,
   * because two things downstream have to know. Responses are redacted for a
   * co-manager (`toManagedListingDTO`), and `update` refuses a co-manager's
   * write to any owner-personal field. A gate that answered only yes-or-no
   * would leave both of those to be remembered separately at each call site,
   * which is exactly how one of them eventually gets forgotten.
   *
   * Still 404-shaped for anyone who is neither, for the reason
   * `loadOwnedOr404` documents: refs are a monotonic sequence, so a 403-vs-404
   * split would be an existence oracle a member could enumerate.
   *
   * Cost on the owner's own path is unchanged. The ownership test is a plain
   * comparison against the row already loaded, and the seat lookup runs only
   * when it fails.
   *
   * Public so `ListingTeamService` can gate every "Meet the team" route with it.
   */
  async loadOwnedOrCoManagedOr404(
    ref: string,
    userId: string,
  ): Promise<ListingManagementAccess> {
    const listing = await this.loadOr404(ref);
    if (listing.ownerId === userId) {
      return { listing, isOwner: true };
    }
    if (await this.coManagers.isActiveCoManager(listing.id, userId)) {
      return { listing, isOwner: false };
    }
    throw new NotFoundException('Listing not found');
  }

  /**
   * Builds the listing response for one of the caller's own management
   * surfaces, tagged with their seat and redacted when that seat is
   * co-manager.
   *
   * Every owner-or-co-manager route returns through this method rather than
   * through `buildDTO`, so there is one place the redaction can be checked and
   * no place it can be skipped.
   */
  private async buildManagedDTO(
    listing: Listing,
    isOwner: boolean,
  ): Promise<ManagedListingDTO> {
    return toManagedListingDTO(await this.buildDTO(listing), isOwner);
  }

  private async buildDTO(listing: Listing): Promise<ListingDTO> {
    const [refs, crops] = await Promise.all([
      new MemberLookup(this.profiles).byUserIds(
        presentActorIds([listing.ownerId]),
      ),
      this.mediaCropService.getMany(listingPhotoKeys(listing)),
    ]);
    return toListingDTO(
      listing,
      actorFromLookup(refs, listing.ownerId) ?? null,
      crops,
    );
  }

  /** `QPL-<year>-<4-digit seq>` (e.g. `QPL-2026-0007`), matching the
   * frontend's `PendingListing.ref` example verbatim. Backed by a dedicated
   * Postgres sequence (`listings_ref_seq`, created in the migration) so it's
   * atomic and monotonic — no retry loop needed, unlike the slug allocation
   * below (a sequence's `nextval()` can never collide). */
  private async nextRef(): Promise<string> {
    const year = new Date().getFullYear();
    const rows = await this.dataSource.query<{ seq: string }[]>(
      "SELECT nextval('listings_ref_seq') AS seq",
    );
    // invariant: `SELECT nextval(...)` always returns exactly one row.
    const seq = Number(rows[0]!.seq);
    return `QPL-${year}-${String(seq).padStart(4, '0')}`;
  }

  // The slug pre-check (`allocateUniqueSlug`) can lose a race to a concurrent
  // submission landing between the read and this INSERT; the unique index on
  // `slug` is the real backstop and turns that race into a 23505, forcing a
  // retry with a freshly recomputed slug (mirrors
  // `CompaniesService.createWithUniqueSlug`/
  // `PartnersService.createWithUniqueSlug`). `ref` is computed once by the
  // caller, outside this loop, since it can never collide.
  private async createWithUniqueSlug(
    ownerId: string | null,
    ref: string,
    dto: ListingCreateInput,
    overrides: Partial<
      Pick<
        Listing,
        | 'status'
        | 'affirmingBaselineAcceptedAt'
        | 'createdByStaffId'
        | 'suggestedByUserId'
        | 'ownerName'
        | 'ownerRole'
        | 'ownerBio'
        | 'rel'
        | 'consentOuting'
        | 'consentGuide'
        | 'linkToProfile'
        | 'visibility'
        | 'ownedBy'
        | OnlineListingFieldName
        | MobileListingFieldName
        | ListingAttributeFieldName
      >
    > = {},
  ): Promise<Listing> {
    const MAX_ATTEMPTS = 5;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const slug = await allocateUniqueSlug(slugify(dto.name, 'listing'), (s) =>
        this.listings.exists({ where: { slug: s } }),
      );

      try {
        return await this.listings.save(
          this.listings.create({
            ref,
            slug,
            ownerId,
            status: ListingStatus.Review,
            // Stamped here, from the server clock, because the submitter
            // agreed to the affirming baseline in the act of submitting.
            // `CreateListingDto.affirmingBaselineAccepted` is `@Equals(true)`
            // on the claim path, so by the time this runs a claim cannot reach
            // it without acceptance, and the client never gets to say WHEN it
            // happened. The suggest and staff paths override it to null.
            affirmingBaselineAcceptedAt: new Date(),
            ...normalizeCreate(dto),
            // The staff authoring and suggest paths' own stamps, spread last
            // so they win over the member defaults above, and on every path
            // the online fields as the online write rules resolved them.
            ...overrides,
          }),
        );
      } catch (err) {
        if (isUniqueViolation(err)) {
          if (attempt < MAX_ATTEMPTS) {
            // Lost the slug race — recompute and retry.
            continue;
          }
          throw new ConflictException(
            'Could not allocate a unique listing slug',
          );
        }
        throw err;
      }
    }
    // Unreachable: the loop either returns a saved listing or throws above.
    throw new ConflictException('Could not allocate a unique listing slug');
  }
}
