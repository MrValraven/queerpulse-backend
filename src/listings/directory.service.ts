import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  ArrayContains,
  DataSource,
  EntityManager,
  In,
  IsNull,
  MoreThanOrEqual,
  Not,
  Raw,
  Repository,
  SelectQueryBuilder,
} from 'typeorm';
import { ContentModerationService } from '../content-moderation/content-moderation.service';
import { toImageUrl } from '../common/image-url';
import { StorageService } from '../storage/storage.service';
import { assertPublicPhotoKey } from '../storage/assert-public-photo-key';
import { planSlotPhotoAdoption } from '../storage/slot-photo-adoption';
import { SlotPhotoKeysService } from '../storage/slot-photo-keys.service';
import { codedErrorBody } from '../common/coded-error';
import { isUniqueViolation } from '../common/db-errors';
import { escapeLikeTerm } from '../common/like-escape';
import {
  foldedHaystack,
  foldedSearchTerm,
  foldedTextExpression,
  LISTING_DIRECTORY_SEARCH_COLUMNS,
  qualifyColumn,
} from '../search/search-text';
import { MemberLookup } from '../common/member-ref';
import {
  DEFAULT_LIST_LIMIT,
  normalizePage,
  paginate,
  Paginated,
} from '../common/pagination';
import {
  Event,
  EventStatus,
  EventVenueConfirmation,
  EventVisibility,
} from '../events/entities/event.entity';
import { MediaCropService } from '../media-crops/media-crops.service';
import { SavedItem, SavedKind } from '../saved/entities/saved-item.entity';
import { Profile } from '../users/entities/profile.entity';
import {
  SafeSpaceMemberVouch,
  safeSpaceVouchByline,
} from '../safe-space-vouches/entities/safe-space-vouch.entity';
import { NotificationType } from '../notifications/entities/notification.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { ReportSubjectType } from '../reports/entities/report.entity';
import { SafeSpaceBadgeService } from '../safe-space-nominations/safe-space-badge.service';
import { CreateListingReviewDto } from './dto/create-review.dto';
import {
  ListAdultDirectoryQuery,
  ListListingDirectoryQuery,
} from './dto/list-directory.query';
import { ListingAccessibilityAnswer } from './listing-accessibility';
import {
  directoryCategoryMatch,
  primaryCategoryClause,
  type DirectoryCategoryScope,
} from './directory-category-filter';
import {
  countDirectoryFacets,
  type DirectoryFacetCounts,
  type DirectoryFacetLift,
} from './directory-facets';
import {
  ADULT_LISTING_CATEGORY_SLUG,
  isAdultListing,
} from './listing-categories';
import {
  LISTING_MODERATION_SUBJECT_TYPES,
  PUBLIC_LINK_COLUMNS,
  publiclyLinkableListings,
  takenDownListingSlugs,
} from './listing-public-link';
import {
  ListingAttributeVocabularyDTO,
  toListingAttributeVocabularyDTO,
} from './listing-attributes';
import { UpdateReviewDto } from './dto/update-review.dto';
import type { ListedListingSearchRow } from './directory-partners-response';
import { DirectoryPartnerPick } from './entities/directory-partner-pick.entity';
import {
  ListingCoManager,
  ListingCoManagerStatus,
} from './entities/listing-co-manager.entity';
import { LISTING_ERROR_CODE } from './listings.constants';
import { ListingReviewHelpfulVote } from './entities/listing-review-helpful-vote.entity';
import { ListingReview } from './entities/listing-review.entity';
import {
  Listing,
  ListingOperatingState,
  ListingStatus,
  SafeSpaceStatus,
  type SafeSpaceVouch,
} from './entities/listing.entity';
import {
  AnySafeSpaceDetailDTO,
  DirectoryCardDTO,
  DirectoryDetailDTO,
  DirectoryPartnerCardDTO,
  DirectoryReviewDTO,
  MovedToListingView,
  PartnerSpaceDTO,
  RemovedSpaceCardDTO,
  ReviewAuthor,
  ReviewDTO,
  ReviewHelpfulDTO,
  SafeSpaceCardDTO,
  SafeSpaceListDTO,
  listingCardPhotoKeys,
  listingPhotoKeys,
  toDirectoryCard,
  toDirectoryDetail,
  toPartnerSpace,
  toRemovedSpaceCard,
  toRemovedSpaceDetail,
  toReviewDTO,
  toSafeSpaceCard,
  toSafeSpaceDetail,
} from './listing-response';
import { loadMemberViewTeam } from './listing-team-member-view';

/**
 * The owner photo one card should render, out of the page's ONE batched
 * lookup (`DirectoryService.resolveOwnerAvatars`). A listing whose owner
 * erased their account has no `ownerId` and therefore no face to show; a
 * missing key means the lookup deliberately skipped that listing (unlinked or
 * anonymous) or the owner's profile is gone.
 *
 * Whether the photo is actually allowed onto the card is decided downstream by
 * `toDirectoryCard`, against the owner's chosen visibility.
 */
function ownerAvatarFor(
  listing: Listing,
  ownerAvatars: Map<string, string | null>,
): string | null {
  const ownerId = listing.ownerId;
  return ownerId === null ? null : (ownerAvatars.get(ownerId) ?? null);
}

/**
 * What global search's Business branch shows for a listing: the same `slug`,
 * `name`, `cat` and `hood` a directory card carries, derived the same way
 * (`cat` is the first category). See `DirectoryService.searchByText`.
 */
export type BusinessSearchRow = Pick<
  DirectoryCardDTO,
  'slug' | 'name' | 'cat' | 'hood'
>;

function toBusinessSearchRow(
  listing: Pick<Listing, 'slug' | 'name' | 'cats' | 'hood'>,
): BusinessSearchRow {
  return {
    slug: listing.slug,
    name: listing.name,
    cat: listing.cats[0] ?? '',
    hood: listing.hood,
  };
}

/**
 * How many 18+ listings `GET /directory/adult` returns. No paging: the set is
 * small, and the Online tab merges it into the page it already holds.
 */
export const ADULT_DIRECTORY_LIMIT = 100;

/**
 * How far back a gathering still makes a listing "host gatherings"
 * (`DirectoryCardDTO.hostsGatherings`): any published public gathering that
 * starts within the last 180 days, or later.
 */
export const HOSTED_GATHERING_LOOKBACK_DAYS = 180;

/** The filters `buildDirectoryQuery` reads off a directory request. */
type DirectoryFilterQuery = Pick<
  ListListingDirectoryQuery,
  | 'cat'
  | 'q'
  | 'safe'
  | 'owned'
  | 'access'
  | 'online'
  | 'mobile'
  | 'attr'
  | 'entry'
  | 'pay'
  | 'lang'
  | 'practice'
>;

/** The vocabulary a request's categories read in: online for the Online tab
 *  (`online=true`) and for the 18+ list, which is online only; the place
 *  types otherwise. */
function directoryCategoryScope(
  query: Pick<ListListingDirectoryQuery, 'online'>,
  adultListings: 'exclude' | 'only',
): DirectoryCategoryScope {
  return query.online === 'true' || adultListings === 'only'
    ? 'online'
    : 'place';
}

/**
 * Public, read-only views over the `listings` (businesses) table for the
 * marketing surfaces — the host page's partner spaces here, and the
 * `/local/directory` grid + detail in later sub-projects. Kept separate from
 * `ListingsService` (which is the owner-scoped submission-tracking surface) so
 * the growing public read logic — filters, ratings, event joins — has its own
 * home and never accidentally exposes owner/moderation fields.
 */
@Injectable()
export class DirectoryService {
  constructor(
    @InjectRepository(Listing) private readonly listings: Repository<Listing>,
    @InjectRepository(ListingReview)
    private readonly reviews: Repository<ListingReview>,
    @InjectRepository(ListingReviewHelpfulVote)
    private readonly helpfulVotes: Repository<ListingReviewHelpfulVote>,
    @InjectRepository(Profile) private readonly profiles: Repository<Profile>,
    @InjectRepository(Event) private readonly events: Repository<Event>,
    @InjectRepository(SavedItem)
    private readonly savedItems: Repository<SavedItem>,
    @InjectRepository(SafeSpaceMemberVouch)
    private readonly memberVouches: Repository<SafeSpaceMemberVouch>,
    private readonly contentModeration: ContentModerationService,
    private readonly notifications: NotificationsService,
    // Batched crop lookup (`MediaCropService.getMany`) for `photoGallery`'s
    // per-slot `photoCrops` sibling.
    private readonly mediaCropService: MediaCropService,
    // A review edit that replaces or clears its photo leaves the previous
    // object in the bucket serving forever otherwise. Best-effort delete, same
    // posture as `ListingsService.deleteOrphanedObjects`.
    private readonly storage: StorageService,
    // The helpful-vote write and the recount of `listing_reviews.helpful` are
    // two statements that must not be observable apart, so they run in one
    // transaction.
    private readonly dataSource: DataSource,
    // The ONE reader of open badge suspensions on this side. Every public read
    // that serialises a safe-space badge asks it for the whole page's answer in
    // a single query (`openSuspensionsByListing`), so the suspension rule lives
    // in one place and no card path re-derives "open means lifted_at IS NULL"
    // for itself.
    private readonly safeSpaceBadges: SafeSpaceBadgeService,
    // SEC-160: copy on write, so a review photo is always a listing-kind key,
    // which the raw key route's review holder check covers.
    private readonly slotPhotoKeys: SlotPhotoKeysService,
  ) {}

  private readonly logger = new Logger(DirectoryService.name);

  // A directory business is reported (and taken down) under either the
  // `business` code (what the directory's own report control sends) or the
  // `listing` code, both keyed by the listing slug. Reads check both.
  private static readonly SUBJECT_TYPES = [...LISTING_MODERATION_SUBJECT_TYPES];

  // A review is reported (and taken down) under the `review` code, keyed by the
  // review's uuid. A hidden OR removed review is dropped from every public
  // review read here — the directory is a public marketing surface with no
  // per-viewer staff role, so a takedown withholds the review from everyone (a
  // removed review isn't rendered as a tombstone here the way a post is; it just
  // vanishes, keeping the star aggregate honest).
  private static readonly REVIEW_SUBJECT_TYPE = 'review';

  // NOT EXISTS predicate dropping any review under a `review` takedown (hidden
  // OR removed) from a review query builder, in-query so pagination/aggregates
  // stay consistent. `reviewIdColumn` is spliced verbatim into raw SQL, so pass
  // an actual column reference (never user input); it is cast to text because
  // `content_moderation.subject_id` is varchar while a review id is uuid. Mirrors
  // `excludeModeratedListings` and `ContentModerationService.excludeHidden`.
  private excludeModeratedReviews(
    qb: SelectQueryBuilder<ListingReview>,
    reviewIdColumn: string,
  ): void {
    qb.andWhere(
      `NOT EXISTS (
        SELECT 1 FROM "content_moderation" "cmr"
        WHERE "cmr"."subject_type" = :reviewSubjectType
          AND "cmr"."subject_id" = ${reviewIdColumn}::text
          AND ("cmr"."hidden_at" IS NOT NULL OR "cmr"."removed_at" IS NOT NULL)
      )`,
      { reviewSubjectType: DirectoryService.REVIEW_SUBJECT_TYPE },
    );
  }

  // Post-query variant for the `find`-based review reads that already hold rows
  // (`getDirectoryBySlug`, `getSafeSpaceBySlug`). Drops any review carrying a
  // `review` takedown so it never renders and never skews the derived rating.
  private async dropModeratedReviews(
    reviews: ListingReview[],
  ): Promise<ListingReview[]> {
    if (!reviews.length) return reviews;
    const states = await this.contentModeration.statesFor(
      DirectoryService.REVIEW_SUBJECT_TYPE,
      reviews.map((review) => review.id),
    );
    return reviews.filter((review) => {
      const state = states.get(review.id);
      return !state || (!state.hidden && !state.removed);
    });
  }

  // A business the owner has reported as PERMANENTLY closed is withdrawn from
  // every public result set: browse, search, the map, the by-member strip, the
  // partner-spaces card, the safe-spaces hub, and every count derived from
  // them. Its detail page still resolves (see `loadLiveOr404`), so existing
  // links, its reviews and its closure notice all survive; it simply stops
  // being offered as somewhere to go.
  //
  // `temporarily_closed` and `moved` are deliberately NOT excluded. Those
  // businesses still exist, and a reader looking for them is better served by
  // finding the listing with a "reopens in September" banner than by finding
  // nothing at all.
  //
  // Expressed as a `<>` predicate rather than an `IN (open, temporarily_closed,
  // moved)` allowlist so a future state added to the enum keeps appearing by
  // default: a new state should have to argue its way OUT of the directory,
  // not be silently dropped from it.
  //
  // A listing its OWNER has paused (`isHiddenByOwner`) is withdrawn from the
  // very same result sets, which is why both predicates live in this one
  // helper rather than as a second condition scattered alongside it. The two
  // answer different questions and must not be folded into each other:
  // `operating_state` is about whether the BUSINESS is trading, and
  // `is_hidden_by_owner` is about whether the owner is currently showing the
  // LISTING. A thriving business can pause its listing; a permanently closed
  // one can leave its listing up so its page and reviews stay where every
  // shared link points.
  //
  // Owner-hidden goes further than permanently-closed in one respect, and
  // deliberately so: it also withholds the DETAIL page (see `loadLiveOr404`).
  // A closed business keeps its page because every link, bookmark and review
  // points there and a 404 would erase the record. A paused listing has no
  // such claim on being readable: the owner asked for it not to be shown, and
  // leaving the page live would answer that request with "shown anyway,
  // just harder to find".
  private excludeHiddenFromDirectory(qb: SelectQueryBuilder<Listing>): void {
    qb.andWhere('listing.operatingState != :permanentlyClosedState', {
      permanentlyClosedState: ListingOperatingState.PermanentlyClosed,
    });
    qb.andWhere('listing.isHiddenByOwner = false');
  }

  // `find()`-option twin of `excludeHiddenFromDirectory` and of the 18+
  // exclusion in `buildDirectoryQuery`, for the read paths that do not build a
  // query builder (`listPartnerSpaces`, `listByMemberSlug`, `listSafeSpaces`).
  // Spread into the `where` object so the filters are applied IN the query,
  // keeping any `take` honest. Every one of those reads is public and
  // CDN-cached, so an 18+ listing appears in none of them, signed in or out.
  // `resolveMovedToListing` reads one row and applies the same filters
  // through `isPubliclyLinkableListing` (`listing-public-link.ts`), which the
  // owner's successor save shares.
  private static readonly PUBLICLY_LISTED = {
    operatingState: Not(ListingOperatingState.PermanentlyClosed),
    isHiddenByOwner: false,
    cats: Not(ArrayContains([ADULT_LISTING_CATEGORY_SLUG])),
  } as const;

  // Excludes moderator-taken-down listings from a directory query, in-query so
  // the "showing X of Y" count stays consistent. The directory is a public
  // marketing surface with no per-viewer staff role — a takedown hides the
  // business from everyone here; the owner still manages it through the
  // owner/admin routes, which do not go through this service.
  private excludeModeratedListings(qb: SelectQueryBuilder<Listing>): void {
    qb.andWhere(
      `NOT EXISTS (
        SELECT 1 FROM "content_moderation" "cm"
        WHERE "cm"."subject_type" IN (:...listingSubjectTypes)
          AND "cm"."subject_id" = listing.slug
          AND ("cm"."hidden_at" IS NOT NULL OR "cm"."removed_at" IS NOT NULL)
      )`,
      { listingSubjectTypes: DirectoryService.SUBJECT_TYPES },
    );
  }

  // Post-query variant for the `find`-based reads (`listByMemberSlug`,
  // `listSafeSpaces`, `listPartnerSpaces`, `listDirectoryPartners`) that
  // don't build a querybuilder. Drops any listing whose slug carries a
  // takedown. Twin of `moderatedListingSlugs` (below): both read the same
  // subject types and count a slug as moderated when it is hidden or removed.
  private async dropModeratedListings<ListingLike extends { slug: string }>(
    rows: ListingLike[],
  ): Promise<ListingLike[]> {
    if (!rows.length) return rows;
    const states = await this.contentModeration.statesForAnyType(
      DirectoryService.SUBJECT_TYPES,
      rows.map((row) => row.slug),
    );
    return rows.filter((row) => {
      const state = states.get(row.slug);
      return !state || (!state.hidden && !state.removed);
    });
  }

  /**
   * The slugs among `slugs` that carry a takedown (hidden or removed) under
   * either listing subject type. Twin of `dropModeratedListings` (above),
   * with the same subject types and the same hidden-or-removed rule, for a
   * caller that holds slugs and needs the answer per slug: the admin partner
   * list reports a moderated partner as `moderated`.
   */
  async moderatedListingSlugs(slugs: readonly string[]): Promise<Set<string>> {
    return takenDownListingSlugs(this.contentModeration, slugs);
  }

  // TRUE for a listing with an OPEN safe-space badge suspension against it.
  //
  // Spliced verbatim into raw SQL (no parameter, no user input) so the same
  // predicate can be used in a WHERE and inside an ORDER BY CASE. It is an
  // EXISTS anti-join rather than a real JOIN on purpose: `paginate()` uses
  // `.skip()/.take()`, and adding a joined table under those turns the row
  // limit into a row-of-the-joined-set limit.
  //
  // NO NEW INDEX IS NEEDED. `UQ_safe_space_badge_suspensions_open` is a partial
  // UNIQUE index over `(listing_id) WHERE lifted_at IS NULL` — the exact shape
  // of this lookup, and already created by
  // `1794730000000-AddSafeSpaceReviewWorkflow`. The suspensions table holds one
  // row per badge under review, which is a handful, so each probe is an index
  // hit on a table that fits in cache.
  private static readonly OPEN_BADGE_SUSPENSION_EXISTS = `EXISTS (
        SELECT 1 FROM "safe_space_badge_suspensions" "ssbs"
        WHERE "ssbs"."listing_id" = listing.id
          AND "ssbs"."lifted_at" IS NULL
      )`;

  // The directory's leading sort key: verified safe spaces whose badge is not
  // under suspension first. Declared after `OPEN_BADGE_SUSPENSION_EXISTS`,
  // which it reads during static initialisation. Shared by the grid
  // (`buildDirectoryQuery`) and global search (`searchByText`), which puts text
  // relevance ahead of it. See `buildDirectoryQuery` for why a suspended badge
  // earns no boost.
  private static readonly VERIFIED_BADGE_FIRST = `CASE WHEN listing.safeSpaceStatus = '${SafeSpaceStatus.Verified}'
                AND NOT ${DirectoryService.OPEN_BADGE_SUSPENSION_EXISTS}
              THEN 0 ELSE 1 END`;

  // The listing name, lowercased and accent-folded exactly like the search
  // term, for the relevance CASE in `searchByText`.
  private static readonly FOLDED_NAME = foldedTextExpression(
    qualifyColumn('listing', 'name'),
  );

  // Which of a page's listings host gatherings, as ONE query per page: an
  // EXISTS probe per listing id, so a listing with fifty gatherings costs the
  // same as one with a single gathering, served by
  // `IDX_events_run_by_listing_id` and `IDX_events_listing_venue_confirmation`.
  //
  // Only `public` gatherings count. A card is the same for every member who
  // reads it, so a members, invite-only, network or community gathering does
  // not reveal itself through this flag (kept as it was when the grid was
  // public; widening it is a product call). A venue attachment counts
  // once the listing's owner confirmed it; a "run by" link needs no
  // confirmation, since only the listing's own team can set it. A gathering a
  // moderator took down (hidden OR removed, `$6`) never counts.
  //
  // Quoted snake_case throughout: raw SQL handed to `query` is never
  // rewritten by TypeORM.
  private static readonly HOSTED_GATHERINGS_SQL = `
    SELECT "listing"."id" AS "listingId"
      FROM "listings" "listing"
     WHERE "listing"."id" = ANY($1::uuid[])
       AND EXISTS (
         SELECT 1
           FROM "events" "event"
          WHERE "event"."status" = $2
            AND "event"."visibility" = $3
            AND "event"."start_at" >= now() - ($5::int * interval '1 day')
            AND (
              "event"."run_by_listing_id" = "listing"."id"
              OR (
                "event"."listing_id" = "listing"."id"
                AND "event"."venue_confirmation" = $4
              )
            )
            AND NOT EXISTS (
              SELECT 1
                FROM "content_moderation" "cm"
               WHERE "cm"."subject_type" = $6
                 AND "cm"."subject_id" = "event"."id"::text
                 AND ("cm"."hidden_at" IS NOT NULL OR "cm"."removed_at" IS NOT NULL)
            )
       )`;

  // Gatherings are reported (and taken down) under the `event` code, keyed by
  // the event's uuid, the same code `EventsService` filters its public reads on.
  private static readonly EVENT_SUBJECT_TYPE: string = ReportSubjectType.Event;

  // `find`-options twin of the takedown clause in `HOSTED_GATHERINGS_SQL`, for
  // the detail's Upcoming block, in-query so `take` still fills with visible
  // rows. The id is cast to text because `content_moderation.subject_id` is
  // varchar while an event id is uuid. Mirrors
  // `EventsService.excludeModeratedEvents`.
  //
  // The cast is `CAST(... AS text)`, never `::text`: inside a `find()` the
  // column arrives as `Event.id`, and TypeORM only rewrites that path into a
  // quoted column when a space, `=`, `)` or `,` follows it. `Event.id::text`
  // reached Postgres raw, folded to `event.id`, and 500'd every venue page
  // with "missing FROM-clause entry for table "event"".
  private static notTakenDownEventId() {
    return Raw(
      (eventIdColumn) => `NOT EXISTS (
        SELECT 1 FROM "content_moderation" "cme"
        WHERE "cme"."subject_type" = :eventSubjectType
          AND "cme"."subject_id" = CAST(${eventIdColumn} AS text)
          AND ("cme"."hidden_at" IS NOT NULL OR "cme"."removed_at" IS NOT NULL)
      )`,
      { eventSubjectType: DirectoryService.EVENT_SUBJECT_TYPE },
    );
  }

  /**
   * Which of these listings currently have their safe-space badge suspended,
   * as ONE query for the whole page.
   *
   * Only listings actually carrying a badge are asked about: a page with no
   * verified spaces on it costs zero queries, and a page full of them costs
   * exactly one. Fetching per card would be an N+1 on the hottest public read
   * in the product.
   */
  private async suspendedBadgeListingIds(
    rows: Pick<Listing, 'id' | 'safeSpaceStatus'>[],
  ): Promise<Set<string>> {
    const badgedListingIds = rows
      .filter((row) => row.safeSpaceStatus === SafeSpaceStatus.Verified)
      .map((row) => row.id);
    if (!badgedListingIds.length) return new Set<string>();
    const openSuspensions =
      await this.safeSpaceBadges.openSuspensionsByListing(badgedListingIds);
    return new Set(openSuspensions.keys());
  }

  /**
   * Which of these listings host gatherings, as ONE query for the whole page
   * (`HOSTED_GATHERINGS_SQL`). An empty page costs no query.
   */
  private async hostedGatheringListingIds(
    rows: Pick<Listing, 'id'>[],
  ): Promise<Set<string>> {
    if (!rows.length) return new Set<string>();
    const hostingRows: { listingId: string }[] = await this.listings.query(
      DirectoryService.HOSTED_GATHERINGS_SQL,
      [
        rows.map((row) => row.id),
        EventStatus.Published,
        EventVisibility.Public,
        EventVenueConfirmation.Confirmed,
        HOSTED_GATHERING_LOOKBACK_DAYS,
        DirectoryService.EVENT_SUBJECT_TYPE,
      ],
    );
    return new Set(hostingRows.map((row) => row.listingId));
  }

  /**
   * Every live listing flagged as a QueerPulse partner venue, for the public
   * host page. Only `status = live` rows surface — a listing still in review
   * must never appear as a partner space even if the flag is set.
   */
  async listPartnerSpaces(): Promise<PartnerSpaceDTO[]> {
    const rows = await this.listings.find({
      where: {
        status: ListingStatus.Live,
        isPartneredWithQueerpulse: true,
        // A partner venue that shut for good is no longer a place anyone can
        // be hosted at, so it drops off the host page entirely, and a venue
        // whose owner paused the listing is not on offer either.
        ...DirectoryService.PUBLICLY_LISTED,
      },
      order: { name: 'ASC' },
      take: DEFAULT_LIST_LIMIT,
    });
    return (await this.dropModeratedListings(rows)).map(toPartnerSpace);
  }

  /**
   * The directory's partner row (`GET /directory/partners`): the listings an
   * admin picked, in the admin's order, as grid cards carrying the admin's
   * note as `partnerNote`.
   *
   * A pick shows only while its listing passes the same four visibility rules
   * as the grid: live, unmoderated, still trading (closed for good drops out)
   * and not paused by its owner. The 18+ category is left out in the query
   * (`PUBLICLY_LISTED`), because this read is CDN-cached and served to
   * everybody from one stored copy. Owner and persona fields are exactly the
   * grid card's (`toDirectoryCards`), so a partner card reveals nothing its
   * grid card would withhold. A pick whose listing fails a rule is skipped
   * and the rest keep their order.
   *
   * The read has no `take`: the write side caps the picks at
   * `DIRECTORY_PARTNER_LIMIT` (12).
   */
  async listDirectoryPartners(): Promise<DirectoryPartnerCardDTO[]> {
    const picks = await this.dataSource.manager.find(DirectoryPartnerPick, {
      select: { listingId: true, note: true },
      order: { position: 'ASC' },
    });
    if (!picks.length) return [];
    const rows = await this.listings.find({
      where: {
        id: In(picks.map((pick) => pick.listingId)),
        status: ListingStatus.Live,
        ...DirectoryService.PUBLICLY_LISTED,
      },
    });
    const visibleRowsById = new Map(
      (await this.dropModeratedListings(rows)).map((row) => [row.id, row]),
    );
    const orderedRows = picks.flatMap(
      (pick) => visibleRowsById.get(pick.listingId) ?? [],
    );
    const notesByListingId = new Map(
      picks.map((pick) => [pick.listingId, pick.note]),
    );
    const cards = await this.toDirectoryCards(orderedRows);
    return cards.map((card) => ({
      ...card,
      partnerNote: notesByListingId.get(card.id) ?? null,
    }));
  }

  /**
   * The listing attribute vocabulary (`listing-attributes.ts`) for the owner
   * wizard, the editor and the directory filters (`GET /directory/attributes`).
   * The write rules in `ListingsService` read the same constants, so the
   * picker can only offer what a save accepts. A fresh copy per call, so a
   * caller cannot mutate the shared constants.
   */
  listAttributeVocabulary(): ListingAttributeVocabularyDTO {
    return toListingAttributeVocabularyDTO();
  }

  /**
   * Builds the shared `WHERE`/`ORDER BY` for the public directory grid (the
   * filters and visibility gates of `buildDirectoryFilters`, then the
   * verified-safe-space-first ordering), factored out so both the bare
   * (`listDirectory`) and paginated (`listDirectoryPage`) read paths apply
   * IDENTICAL filtering/ordering and only differ in how the result set is
   * bounded (`take` vs `paginate`'s `skip`/`take`).
   */
  private buildDirectoryQuery(
    query: DirectoryFilterQuery,
    // `exclude` for every grid read, which leaves the 18+ listings to their
    // own chip. `only` for `GET /directory/adult`.
    adultListings: 'exclude' | 'only' = 'exclude',
  ): SelectQueryBuilder<Listing> {
    const qb = this.buildDirectoryFilters(query, adultListings, null);

    // Verified safe spaces surface first regardless of `safe` filter (a
    // no-op when `safe=verified` already restricts the set to verified-only,
    // but keeps the default/unfiltered grid boosting them ahead of the
    // existing name order, which remains the tiebreaker). Boost happens in
    // the SQL `ORDER BY`, so it stays correct across `take`/pagination.
    //
    // A SUSPENDED badge does not earn the boost. Promoting a space the platform
    // has just stopped vouching for to the top of the grid is the loudest
    // possible version of the claim this whole mechanism exists to withdraw.
    // The suspension probe sits after the cheap column test in the same `AND`,
    // so the planner only runs it for rows that actually carry a badge.
    return qb
      .orderBy(DirectoryService.VERIFIED_BADGE_FIRST, 'ASC')
      .addOrderBy('listing.name', 'ASC');
  }

  /**
   * The grid's `WHERE` alone: every filter and visibility gate
   * `buildDirectoryQuery` applies, with no ordering, so the facet counts
   * (`countDirectoryFacets`) aggregate over exactly the rows the cards come
   * from. `lift` leaves that one filter group's own predicate off, so its
   * options can be counted "as if picked" under every other filter (the
   * volunteering board's `boardBaseQuery` is the same contract). The
   * visibility gates (live, takedowns, closed or paused, 18+) are never
   * lifted: a hidden listing must not leak through a count either.
   */
  private buildDirectoryFilters(
    query: DirectoryFilterQuery,
    adultListings: 'exclude' | 'only',
    lift: DirectoryFacetLift | null,
  ): SelectQueryBuilder<Listing> {
    const qb = this.listings
      .createQueryBuilder('listing')
      .where('listing.status = :status', { status: ListingStatus.Live });

    if (lift !== 'cat' && query.cat?.length) {
      // The primary category, read in the tab's vocabulary; several chips
      // are an OR (see `ListListingDirectoryQuery.cat`).
      const categoryMatch = directoryCategoryMatch(
        query.cat,
        directoryCategoryScope(query, adultListings),
      );
      qb.andWhere(
        primaryCategoryClause('categoryValues', 'categoryLegacyValues'),
        {
          categoryValues: categoryMatch.storedValues,
          categoryLegacyValues: categoryMatch.foldedLegacyValues,
        },
      );
    }

    if (query.q) {
      const term = `%${escapeLikeTerm(query.q.trim().toLowerCase())}%`;
      // Accent-folded on both sides, so "principe real" finds a listing in
      // "Príncipe Real" and "sao" finds "São".
      qb.andWhere(
        `${foldedHaystack('listing', LISTING_DIRECTORY_SEARCH_COLUMNS)} LIKE ${foldedSearchTerm('term')} ESCAPE '\\'`,
        { term },
      );
    }

    if (query.safe === 'verified') {
      // "Show me only verified safe spaces" is a request for the badge as it
      // reads TODAY, so a badge under suspension does not answer it. Filtered
      // in-query rather than after the fetch, which is what keeps
      // `listDirectoryPage`'s `total` honest: a suspended space is neither
      // returned nor counted.
      qb.andWhere('listing.safeSpaceStatus = :safeSpaceStatus', {
        safeSpaceStatus: SafeSpaceStatus.Verified,
      });
      qb.andWhere(`NOT ${DirectoryService.OPEN_BADGE_SUSPENSION_EXISTS}`);
    }

    if (lift !== 'owned' && query.owned?.length) {
      // Array overlap (`&&`): a listing matches when its owner declared ANY of
      // the requested values, so several values are an OR. Self-declared by
      // the owner, never verified. Filtered in the query so
      // `listDirectoryPage`'s `total` counts only matching rows.
      qb.andWhere('listing.ownedBy && :ownedBy', { ownedBy: query.owned });
    }

    if (query.attr?.length) {
      // ONE containment test: the listing carries every requested attribute
      // (an AND), served by the GIN index `IDX_listings_attributes`. The
      // query DTO answers 400 to a sensitive or unknown slug, so neither
      // reaches here. In the query, so the paged `total` counts only matches.
      qb.andWhere(
        '"listing"."attributes" @> CAST(:attributeFilter AS text[])',
        {
          attributeFilter: query.attr,
        },
      );
    }

    if (lift !== 'entry' && query.entry) {
      qb.andWhere('"listing"."entry_mode" = :entryModeFilter', {
        entryModeFilter: query.entry,
      });
    }

    if (query.pay?.length) {
      // Every requested way to pay (an AND).
      qb.andWhere('"listing"."payments" @> CAST(:paymentFilter AS text[])', {
        paymentFilter: query.pay,
      });
    }

    if (lift !== 'lang' && query.lang?.length) {
      // Overlap (`&&`): any requested language is enough, so several are an OR.
      qb.andWhere('"listing"."langs" && CAST(:languageFilter AS text[])', {
        languageFilter: query.lang,
      });
    }

    if (query.practice?.length) {
      // Every requested practice (an AND), served by the GIN index
      // `IDX_listings_inclusion_practices`.
      qb.andWhere(
        '"listing"."inclusion_practices" @> CAST(:practiceFilter AS text[])',
        { practiceFilter: query.practice },
      );
    }

    if (query.access?.length) {
      // Every requested question, set to `yes`, as ONE jsonb object. A single
      // containment test (`@>`) means "holds all of these", so multiple
      // requirements are an AND in one indexable predicate rather than N
      // separate ones — and `@>` is the operator
      // `IDX_listings_accessibility_answers` (jsonb_path_ops GIN) exists to
      // serve, so this stays an index scan as the directory grows.
      //
      // Only `yes` is written into the requirement, which is what makes
      // `unknown` a non-match. `unknown` is a real stored value, so a row that
      // has never been asked about step-free access holds
      // `{"step-free-entrance":"unknown"}` and simply fails containment. It is
      // never presented as a match, never boosted, and never backfilled with an
      // optimistic guess. A member filtering on an access need is planning
      // around it, and "nobody has told us" cannot be allowed to read as "yes".
      const accessRequirement = Object.fromEntries(
        query.access.map((slug) => [slug, ListingAccessibilityAnswer.Yes]),
      );
      qb.andWhere(
        'listing.accessibilityAnswers @> CAST(:accessRequirement AS jsonb)',
        { accessRequirement: JSON.stringify(accessRequirement) },
      );
    }

    if (query.online === 'true') {
      // "Sells online": online-only listings and places that also sell
      // online. In the query, so `listDirectoryPage`'s `total` counts only
      // matching rows and the Online tab reads an honest count.
      qb.andWhere(
        '("listing"."online" = true OR "listing"."has_online_shop" = true)',
      );
    }

    if (query.mobile === 'true') {
      // "Out and about": no premises. Never online as well
      // (`CHK_listings_not_online_and_mobile`).
      qb.andWhere('"listing"."mobile" = true');
    }

    // The 18+ category stays off every public grid. This query backs
    // CDN-cached reads served to everybody from one stored copy, so it carries
    // no per-caller variant; signed-in members ask `GET /directory/adult`,
    // which passes `only`.
    qb.andWhere(
      adultListings === 'only'
        ? ':adultCategory = ANY("listing"."cats")'
        : 'NOT (:adultCategory = ANY("listing"."cats"))',
      { adultCategory: ADULT_LISTING_CATEGORY_SLUG },
    );

    this.excludeModeratedListings(qb);
    // Applied here, in the ONE query both the bare list and the paginated page
    // share, so browse, category filters, free-text search, the map pins and
    // the "related places" strip all drop permanently closed businesses and
    // owner-paused listings together, and `listDirectoryPage`'s `total`
    // counts only what a visitor can actually reach.
    this.excludeHiddenFromDirectory(qb);

    return qb;
  }

  /**
   * Every live listing for the public `/local/directory` grid, optionally
   * filtered by category and free-text search. Returns the full result set
   * capped at `DEFAULT_LIST_LIMIT` (never a `Paginated` envelope) — kept for
   * the frontend's whole-catalog callers (venue picker, @mention suggestions,
   * "related places") that need the whole working set client-side. Global
   * search reads `searchByText` (below). The
   * `/local/directory` grid itself instead calls `listDirectoryPage` (below)
   * when it wants real pagination — see `ListListingDirectoryQuery.page`'s doc
   * comment for why the two coexist.
   */
  async listDirectory(
    query: ListListingDirectoryQuery,
  ): Promise<DirectoryCardDTO[]> {
    const rows = await this.buildDirectoryQuery(query)
      .take(DEFAULT_LIST_LIMIT)
      .getMany();
    return this.toDirectoryCards(rows);
  }

  /**
   * The Business branch of global search (ENG-445): the directory's own
   * filters with `q` as the only one, bounded to the `limit` rows the caller
   * shows and ordered by how well the NAME matches before the grid's badge
   * and name order.
   *
   * `listDirectory` reads up to `DEFAULT_LIST_LIMIT` (200) rows and resolves
   * crops, owner avatars and suspensions for all of them, which search then
   * cut to six, alphabetically, so a business named exactly what was typed
   * could sit below the cut. Every visibility rule (live, moderation
   * takedown, closed or paused) is in the SQL, so reading exactly `limit`
   * rows never comes back short.
   *
   * Relevance tiers, over the same case- and accent-folded fields the
   * filter matches: the name equals the term, the name starts with it, the name
   * contains it, then a blurb or neighbourhood hit.
   *
   * A search result shows a name, a category and a neighbourhood, so only
   * those columns are read and none of the card lookups (crops, owner
   * avatars, badge suspensions) run: each only decorates a card, and search
   * shows no card. The suspension lookup never drops a row (it only changes
   * how a badge reads), and the badge order already accounts for suspensions
   * in SQL.
   */
  async searchByText(
    term: string,
    limit: number,
  ): Promise<BusinessSearchRow[]> {
    return (await this.searchListedListings(term, limit)).map(
      toBusinessSearchRow,
    );
  }

  /**
   * The query behind `searchByText`, answering the listing id as well, for
   * the admin partner picker (`DirectoryPartnersService`), which adds a
   * listing by id. Same filters, same relevance tiers, same `limit`: by
   * folded name (a blurb or neighbourhood hit ranks after name hits), then
   * the grid's verified-badge order, then name, over live, publicly listed,
   * unmoderated listings outside the 18+ category.
   */
  async searchListedListings(
    term: string,
    limit: number,
  ): Promise<ListedListingSearchRow[]> {
    const loweredTerm = term.trim().toLowerCase();
    const escapedTerm = escapeLikeTerm(loweredTerm);
    const rows = await this.buildDirectoryQuery({ q: term })
      .select([
        'listing.id',
        'listing.slug',
        'listing.name',
        'listing.cats',
        'listing.hood',
      ])
      .orderBy(
        `CASE WHEN ${DirectoryService.FOLDED_NAME} = ${foldedSearchTerm('directoryRankExact')} THEN 0
              WHEN ${DirectoryService.FOLDED_NAME} LIKE ${foldedSearchTerm('directoryRankPrefix')} ESCAPE '\\' THEN 1
              WHEN ${DirectoryService.FOLDED_NAME} LIKE ${foldedSearchTerm('directoryRankContains')} ESCAPE '\\' THEN 2
              ELSE 3 END`,
        'ASC',
      )
      .addOrderBy(DirectoryService.VERIFIED_BADGE_FIRST, 'ASC')
      .addOrderBy('listing.name', 'ASC')
      .setParameters({
        directoryRankExact: loweredTerm,
        directoryRankPrefix: `${escapedTerm}%`,
        directoryRankContains: `%${escapedTerm}%`,
      })
      .take(limit)
      .getMany();
    return rows;
  }

  /**
   * Maps a fetched set of listings to public directory cards with ONE batched
   * lookup each for crops, owner avatars and badge suspensions, so the cost
   * stays flat per page with no per-row query. `toDirectoryCard` is
   * deliberately not passed straight to `map`: the array index would arrive
   * as its crop Map.
   */
  private async toDirectoryCards(rows: Listing[]): Promise<DirectoryCardDTO[]> {
    // A card shows its cover photo (own cover or first gallery photo) and no
    // shop items, so shop item photos stay out of the lookup
    // (`listingCardPhotoKeys`).
    const crops = await this.mediaCropService.getMany(
      rows.flatMap((row) => listingCardPhotoKeys(row)),
    );
    const ownerAvatars = await this.resolveOwnerAvatars(rows);
    // ONE query for the page's suspensions, never one per card.
    const suspendedBadges = await this.suspendedBadgeListingIds(rows);
    // ONE query answers hosted gatherings for the whole page.
    const hostedGatherings = await this.hostedGatheringListingIds(rows);
    return rows.map((row) =>
      toDirectoryCard(
        row,
        crops,
        undefined,
        ownerAvatarFor(row, ownerAvatars),
        suspendedBadges.has(row.id),
        hostedGatherings.has(row.id),
      ),
    );
  }

  /**
   * Paginated variant of `listDirectory` backing the `/local/directory` grid
   * (HSG-5 of the 2026-08-20 gap audit): real `PAGE_SIZE`-at-a-time offset
   * pagination via the shared `paginate()` helper, with an honest `total`
   * across every matching row (not the old silent `DEFAULT_LIST_LIMIT` cap).
   * Same filters/ordering as `listDirectory` (shared `buildDirectoryQuery`).
   * The first page also carries `facets` (`DirectoryFacetCounts`), the
   * availability count of every filter option.
   */
  async listDirectoryPage(
    query: ListListingDirectoryQuery,
  ): Promise<Paginated<DirectoryCardDTO> & { facets?: DirectoryFacetCounts }> {
    const page = normalizePage(query.page);
    const pageOfCards = paginate(
      this.buildDirectoryQuery(query),
      page,
      (rows) => this.toDirectoryCards(rows),
    );
    // The facets ride the FIRST page alone: every later page of one filter
    // run shares them, and the Map and Online tabs pull every page, so
    // counting again per page would only repeat five scans. The page and the
    // facet scans are independent, so they go out together.
    if (page !== 1) return pageOfCards;
    const [cards, facets] = await Promise.all([
      pageOfCards,
      countDirectoryFacets(
        (lift) => this.buildDirectoryFilters(query, 'exclude', lift),
        directoryCategoryScope(query, 'exclude'),
      ),
    ]);
    return { ...cards, facets };
  }

  /**
   * The live 18+ listings, for a signed-in member who turned on "Show 18+
   * shops" in the Online tab (`GET /directory/adult`, `private, no-store`).
   * The grid's own filters, visibility rules and order, narrowed to the
   * `intimacy` category and capped at `ADULT_DIRECTORY_LIMIT`.
   */
  async listAdultDirectory(
    query: ListAdultDirectoryQuery,
  ): Promise<DirectoryCardDTO[]> {
    const rows = await this.buildDirectoryQuery(query, 'only')
      .take(ADULT_DIRECTORY_LIMIT)
      .getMany();
    return this.toDirectoryCards(rows);
  }

  /**
   * Every live directory listing owned by one member, addressed by the member's
   * profile slug — backs the "businesses run by <member>" strip on public
   * profiles. Returns the SAME redacted `DirectoryCardDTO` shape as the public
   * grid (never the owner-scoped `ListingDTO`, which carries contact/consent
   * PII). An unknown or inactive slug simply yields an empty array (200): a
   * member may run no listings, so this is not a 404 case.
   *
   * Only listings whose owner is publicly named appear here, by the same rule
   * as `isOwnerPubliclyNamed` in listing-response: `linkToProfile` is on AND
   * the chosen visibility is neither `anon` nor `role` (an unset or legacy
   * value counts as public, as it does there). The strip sits on the member's
   * own profile, so listing a business here IS the tie between that person
   * and the business. An owner who picked "anonymous" or "role only", or who
   * kept the listing off their profile, asked for exactly that tie to stay
   * unpublished, and the card's own redaction cannot undo it once the card is
   * rendered under their name.
   */
  async listByMemberSlug(memberSlug: string): Promise<DirectoryCardDTO[]> {
    const ownerUserId = await new MemberLookup(this.profiles).userIdForSlug(
      memberSlug,
    );
    if (!ownerUserId) return [];

    const rows = await this.listings.find({
      where: {
        ownerId: ownerUserId,
        status: ListingStatus.Live,
        // "Businesses run by <member>" is a present-tense claim about what
        // they run now, so a business they closed for good leaves the strip,
        // and so does one whose listing they have paused.
        ...DirectoryService.PUBLICLY_LISTED,
        // `isOwnerPubliclyNamed`, applied in the query so `take` stays honest.
        // `visibility` is a NOT NULL column, so `NOT IN` keeps the unset ''.
        linkToProfile: true,
        visibility: Not(In(['anon', 'role'])),
      },
      order: { createdAt: 'DESC' },
      take: DEFAULT_LIST_LIMIT,
    });
    const visibleRows = await this.dropModeratedListings(rows);
    // ONE batched crop lookup for the strip's cover photos (see
    // `listDirectory`), never a per-row query.
    const crops = await this.mediaCropService.getMany(
      visibleRows.flatMap((row) => listingCardPhotoKeys(row)),
    );
    const ownerAvatars = await this.resolveOwnerAvatars(visibleRows);
    // ONE query for the strip's suspensions, never one per card.
    const suspendedBadges = await this.suspendedBadgeListingIds(visibleRows);
    const hostedGatherings = await this.hostedGatheringListingIds(visibleRows);
    return visibleRows.map((row) =>
      toDirectoryCard(
        row,
        crops,
        undefined,
        ownerAvatarFor(row, ownerAvatars),
        suspendedBadges.has(row.id),
        hostedGatherings.has(row.id),
      ),
    );
  }

  /**
   * One live directory listing by slug, for the detail page. 404s unless the
   * listing exists AND is live: a listing still in review must never be
   * reachable through the public directory even if its slug is guessed.
   *
   * Deliberately does NOT apply the permanently-closed exclusion the list
   * reads do. A closed business still has to have a page: every link ever
   * shared to it, every bookmark, every search-engine result and every review
   * members wrote points here, and answering those with a 404 would erase the
   * record instead of correcting it. The page renders the closure notice from
   * `operatingState` and stops being somewhere the directory sends people.
   *
   * Members only since 2026-12-02: the one caller is
   * `DirectoryController.getDirectoryListing`, behind the class-level
   * `ActiveMemberGuard`, so the viewer is always a signed-in active member.
   * An 18+ listing reads like any other, the `upcoming` block carries
   * `public` and `members` gatherings with pending venue attachments
   * flagged, and the `team` block reads the member variant.
   */
  async getDirectoryBySlug(
    slug: string,
    /**
     * The signed-in member's user id. Two blocks read it. The `team` block is
     * the one block-aware block on this page: it drops each persona or member
     * that has a block with this caller either way, and each member who hid
     * their profile from them. The embedded `reviews` read it for `hasVoted`,
     * this member's own helpful vote on each review. The route sends
     * `private, no-store`, so the per-viewer answer never reaches a shared
     * cache.
     */
    viewerUserId: string,
  ): Promise<DirectoryDetailDTO> {
    const listing = await this.loadLiveOr404(slug);
    // "Meet the team": two queries and one crop lookup, the second query and
    // the lookup only when the listing has a visible member. It reads nothing
    // the other loads produce, so it starts now and runs beside them. The
    // no-op catch keeps a failure here from going unhandled when an earlier
    // await throws first; the `await` below still surfaces it.
    const teamPromise = loadMemberViewTeam(
      this.dataSource.manager,
      this.mediaCropService,
      listing.id,
      { userId: viewerUserId },
    );
    void teamPromise.catch(() => undefined);
    // Bounded: the detail card embeds the review list AND derives its rating
    // aggregate from this same array, so `take` must sit well above any real
    // listing's review count (DEFAULT_LIST_LIMIT is sized for exactly that) to
    // avoid skewing the rating — full pagination is served separately by
    // `listReviews`. Order matches `listReviews` (newest first).
    const allReviews = await this.reviews.find({
      where: { listingId: listing.id },
      order: { createdAt: 'DESC' },
      take: DEFAULT_LIST_LIMIT,
    });
    // Drop moderator-taken-down reviews before they reach the DTO or the derived
    // rating aggregate.
    const reviews = await this.dropModeratedReviews(allReviews);
    // Upcoming events at this venue — soonest first, capped so the sidebar card
    // stays short. `new Date()` here is server "now" at request time (not a
    // cached value), which is exactly the cutoff we want.
    //
    // The `visibility` predicate is the point of this query. The tiers
    // `invite_only`, `network`, `extended_network` and `community` encode
    // per-viewer audience rules (`EventAudienceGateService`) a venue page
    // does not compute, so this read never carries them: "Trans peer support,
    // Tuesday 19:00" must never surface on a venue page for a member outside
    // its audience. `public` and `members` are the two tiers every active
    // member may see.
    //
    // VENUE CONSENT (LOC-16): an attachment starts `pending`, since the host
    // picked this business out of the directory and its owner has not
    // answered yet. Hiding every pending attachment until an owner acts would
    // leave gatherings that really are happening at that venue undiscoverable
    // indefinitely (most listings are unclaimed or belong to somebody who may
    // never sign in), so the member page carries them, flagged
    // `venueConfirmed: false` so the card can say a member listed this and the
    // venue has not confirmed it. Inside the community an unconfirmed listing
    // is legible as one member's claim, which is exactly what it is.
    //
    // The scope is lifted into its own object so the two schedule arms below
    // cannot drift apart. Every narrowing condition (listing, published,
    // visibility tier) is carried by both venue arms, so the OR stays a
    // conjunct of this scope and can widen nothing: the venue arms differ only
    // in which timestamp they test.
    //
    // A gathering a moderator took down never shows, on either pair of arms.
    // Both scopes spread this one object so no arm can lose the exclusion.
    const notTakenDownScope = { id: DirectoryService.notTakenDownEventId() };
    const upcomingScope = {
      ...notTakenDownScope,
      listingId: listing.id,
      status: EventStatus.Published,
      visibility: In([EventVisibility.Public, EventVisibility.Members]),
    };
    // A gathering that is UNDERWAY is still upcoming, matching browse's
    // 'upcoming' predicate in `EventsService.list`: a venue's page kept
    // dropping tonight's party at the moment its doors opened.
    // `endAt: MoreThanOrEqual(now)` carries the `end_at IS NOT NULL` half for
    // free, since SQL never matches a NULL against `>=`.
    const now = new Date();
    // "Run by" (this listing's business runs the gathering) is a second pair
    // of arms. It carries every narrowing condition of the venue arms
    // (published, the visibility tier). Only the listing's own team can name
    // it as running a gathering (`ListingRunByService`), so a run-by item
    // never waits on a venue owner's consent.
    // It never names `listingId`, so it cannot pull a gathering in through
    // its venue. A gathering matching both pairs is one row, which
    // `toListingUpcomingEvent` reads as `runBy`.
    const runByScope = {
      ...notTakenDownScope,
      runByListingId: listing.id,
      status: EventStatus.Published,
      visibility: upcomingScope.visibility,
    };
    const upcoming = await this.events.find({
      where: [
        { ...upcomingScope, startAt: MoreThanOrEqual(now) },
        { ...upcomingScope, endAt: MoreThanOrEqual(now) },
        { ...runByScope, startAt: MoreThanOrEqual(now) },
        { ...runByScope, endAt: MoreThanOrEqual(now) },
      ],
      order: { startAt: 'ASC' },
      take: 4,
    });
    // How many members bookmarked this listing — `subjectId` is the listing
    // SLUG (the frontend's Save button builds `listing:${slug}` as the
    // composite ref; see `DirectoryActionBar.tsx`), not the `ref`/uuid.
    const savedCount = await this.savedItems.count({
      where: { subjectType: SavedKind.Listing, subjectId: listing.slug },
    });
    const reviewAuthors = await this.resolveReviewAuthors(reviews);
    // The same one-query vote lookup `listReviews` makes, so the embedded
    // review list and the paginated one agree on `hasVoted`.
    const votedReviewIds = await this.loadVotedReviewIds(reviews, viewerUserId);
    const ownerIdentity = await this.resolveOwnerIdentity(listing);
    const memberVouches = await this.loadSafeSpaceMemberVouches(listing.id);
    const crops = await this.mediaCropService.getMany(
      listingPhotoKeys(listing),
    );
    const movedToListing = await this.resolveMovedToListing(listing);
    // The detail inherits the card's badge fields, so it has to resolve the
    // same suspension the grid does. One row, one query, and only when the
    // listing actually carries a badge.
    const suspendedBadges = await this.suspendedBadgeListingIds([listing]);
    // The same one-query lookup the grid uses, so a card and its page agree.
    const hostedGatherings = await this.hostedGatheringListingIds([listing]);
    const team = await teamPromise;
    return toDirectoryDetail(
      listing,
      reviews,
      upcoming,
      savedCount,
      votedReviewIds,
      reviewAuthors,
      ownerIdentity.slug,
      ownerIdentity.avatarUrl,
      memberVouches,
      crops,
      movedToListing,
      suspendedBadges.has(listing.id),
      hostedGatherings.has(listing.id),
      team,
    );
  }

  /**
   * The successor listing a `moved` business points at, resolved to the slug
   * and name its banner links with. `null` unless the state is actually
   * `moved` and a successor was recorded.
   *
   * The successor is re-checked at READ time, not trusted from the write: it
   * has to still be live and must not itself be permanently closed, because a
   * "we moved here" link that lands on a 404 or on another closed business is
   * worse than no link. The owner-side write check
   * (`ListingsService.resolveSuccessorListingId`) cannot cover this, since the
   * successor can be taken down or shut long after the move was recorded.
   *
   * ENG-742. The rule is `isPubliclyLinkableListing` (`listing-public-link.ts`):
   * live, shown by its owner, still trading (permanently closed is out), outside the 18+
   * category, and not taken down by a moderator (the link would lead to a
   * 404, see `assertNotModerated`). The save check and the editor's picker
   * read the same rule, so an owner can only pick a successor this link shows.
   */
  private async resolveMovedToListing(
    listing: Listing,
  ): Promise<MovedToListingView | null> {
    if (
      listing.operatingState !== ListingOperatingState.Moved ||
      listing.movedToListingId === null
    ) {
      return null;
    }
    const successor = await this.listings.findOne({
      where: { id: listing.movedToListingId },
      select: ['name', ...PUBLIC_LINK_COLUMNS],
    });
    if (!successor) return null;
    const survivingSuccessors = await publiclyLinkableListings(
      this.contentModeration,
      [successor],
    );
    const survivingSuccessor = survivingSuccessors[0];
    if (!survivingSuccessor) return null;
    return {
      slug: survivingSuccessor.slug,
      name: survivingSuccessor.name,
    };
  }

  /**
   * The publicly renderable avatar for any member reference on a directory
   * surface (listing owner, review author).
   *
   * A raw `profiles.avatarUrl` column value is a bare STORAGE KEY for every
   * member who UPLOADED their photo (only a Google sign-in leaves an absolute
   * URL there), and a bare key renders as a broken relative image on the
   * client. `toImageUrl` turns it into the `/files/:key` URL the browser can
   * actually load. It also honours the member's own `photoVisible` switch, so
   * someone who turned their face off does not have it reappear here. This is
   * the same contract `toMemberRef` applies to every other cross-domain member
   * reference.
   */
  private static publicAvatarUrl(profile: {
    avatarUrl: string | null;
    photoVisible: boolean;
  }): string | null {
    return profile.photoVisible ? toImageUrl(profile.avatarUrl) : null;
  }

  /**
   * The listing owner's public profile slug + avatar for the "Who runs it"
   * card ("View profile" deep link + real photo) — but only when they linked
   * their profile (`linkToProfile`) AND their chosen visibility exposes their
   * identity. `anon`/`role` deliberately reveal neither (mirrors
   * `ownerIdentity`'s redaction in listing-response), and an owner whose
   * profile no longer exists resolves to both `null`.
   */
  private async resolveOwnerIdentity(
    listing: Listing,
  ): Promise<{ slug: string | null; avatarUrl: string | null }> {
    if (
      !listing.linkToProfile ||
      listing.visibility === 'anon' ||
      listing.visibility === 'role'
    ) {
      return { slug: null, avatarUrl: null };
    }
    // NULL once the owner erased their account
    // (`SetNullContentAuthorFksOnUserErasure1794610000000`). The venue entry
    // stays live and unclaimed, with no member to link out to.
    const ownerId = listing.ownerId;
    const profile =
      ownerId === null
        ? null
        : await this.profiles.findOne({
            where: { userId: ownerId },
            select: { slug: true, avatarUrl: true, photoVisible: true },
          });
    return {
      slug: profile?.slug ?? null,
      avatarUrl: profile ? DirectoryService.publicAvatarUrl(profile) : null,
    };
  }

  /**
   * Batch-resolve the profile photo of every card's owner, keyed by `ownerId`,
   * so the "run by <first>" line on a grid of listings shows the member's face
   * instead of initials over a tint. One `IN (...)` query for the whole page,
   * never one per card — the same shape as `resolveReviewAuthors`.
   *
   * Listings whose owner reveals nothing (unlinked, `anon`, `role`) are left
   * out of the query entirely rather than fetched and discarded: the photo is
   * as identifying as the name, and the cheapest way not to leak it is not to
   * read it. `toDirectoryCard` re-applies that same redaction on the value it
   * is handed, so the guarantee does not depend on this filter alone.
   */
  private async resolveOwnerAvatars(
    listings: Listing[],
  ): Promise<Map<string, string | null>> {
    const ownerIds = [
      ...new Set(
        listings
          .filter(
            (listing) =>
              listing.linkToProfile &&
              listing.visibility !== 'anon' &&
              listing.visibility !== 'role',
          )
          .map((listing) => listing.ownerId)
          .filter((ownerId): ownerId is string => ownerId !== null),
      ),
    ];
    if (ownerIds.length === 0) return new Map();
    const profiles = await this.profiles.find({
      where: { userId: In(ownerIds) },
      select: { userId: true, avatarUrl: true, photoVisible: true },
    });
    return new Map(
      profiles.map((profile) => [
        profile.userId,
        DirectoryService.publicAvatarUrl(profile),
      ]),
    );
  }

  /**
   * Batch-resolve each review's author identity (profile slug + avatar), keyed
   * by `reviewerId`, so member-authored reviews carry a clickable name and a
   * real photo. Seeded/imported reviews (null `reviewerId`) and members whose
   * profile no longer exists are simply absent from the map — those rows render
   * with initials only, unlinked. One `IN (...)` query, never N+1.
   */
  private async resolveReviewAuthors(
    reviews: ListingReview[],
  ): Promise<Map<string, ReviewAuthor>> {
    const reviewerIds = [
      ...new Set(
        reviews
          .map((review) => review.reviewerId)
          .filter((id): id is string => id !== null),
      ),
    ];
    if (reviewerIds.length === 0) return new Map();
    const profiles = await this.profiles.find({
      where: { userId: In(reviewerIds) },
      select: { userId: true, slug: true, avatarUrl: true, photoVisible: true },
    });
    return new Map(
      profiles.map((profile) => [
        profile.userId,
        {
          slug: profile.slug,
          avatarUrl: DirectoryService.publicAvatarUrl(profile),
        },
      ]),
    );
  }

  /**
   * The ids of the given reviews that this member has marked helpful, for the
   * `hasVoted` flag on each review in `listReviews` and `getDirectoryBySlug`.
   * One `IN (...)` query on `listing_review_helpful_votes` covers the whole
   * page, and the lookup is skipped when the page holds no reviews.
   */
  private async loadVotedReviewIds(
    reviews: ListingReview[],
    viewerUserId: string,
  ): Promise<Set<string>> {
    if (reviews.length === 0) return new Set();
    const votes = await this.helpfulVotes.find({
      where: {
        voterId: viewerUserId,
        reviewId: In(reviews.map((review) => review.id)),
      },
      select: { reviewId: true },
    });
    return new Set(votes.map((vote) => vote.reviewId));
  }

  /**
   * The active member-written vouches for a space, resolved to the raw
   * `SafeSpaceVouch` display shape so `toDirectoryDetail`/`toSafeSpaceDetail`
   * can merge them alongside the moderator-curated jsonb vouches. Anonymous
   * rows never resolve a profile — the voucher's identity is shielded to a
   * generic name, matching the member-vouch module's anonymity guarantee. The
   * `note` is the vouch text; `byline` derives from the relationship;
   * `when` is a stable "Mon YYYY" label from the created date.
   */
  private async loadSafeSpaceMemberVouches(
    listingId: string,
  ): Promise<SafeSpaceVouch[]> {
    const rows = await this.memberVouches.find({
      where: { listingId, withdrawnAt: IsNull() },
      order: { createdAt: 'DESC' },
    });
    if (rows.length === 0) return [];
    const namedVoucherIds = [
      ...new Set(
        rows.filter((row) => !row.anonymous).map((row) => row.voucherId),
      ),
    ];
    const profiles = namedVoucherIds.length
      ? await this.profiles.find({
          where: { userId: In(namedVoucherIds) },
          select: { userId: true, firstName: true, lastName: true },
        })
      : [];
    const profilesByUserId = new Map(
      profiles.map((profile) => [profile.userId, profile]),
    );
    const shieldedName = 'A QueerPulse member';
    return rows.map((row) => {
      const profile = row.anonymous
        ? undefined
        : profilesByUserId.get(row.voucherId);
      const resolvedName = profile
        ? `${profile.firstName} ${profile.lastName}`.trim()
        : '';
      return {
        name: resolvedName || shieldedName,
        byline: safeSpaceVouchByline(row.relationship),
        text: row.note ?? '',
        when: row.createdAt.toLocaleDateString('en-US', {
          month: 'short',
          year: 'numeric',
        }),
      };
    });
  }

  /** Paginated reviews for one live listing. Members only: the one caller,
   * `DirectoryController.listReviews`, sits behind the class-level
   * `ActiveMemberGuard`, so an 18+ listing's reviews load like any other.
   * Each review comes back with `hasVoted`, the reading member's own helpful
   * vote on it, read in one batched query per page. */
  async listReviews(
    slug: string,
    viewerUserId: string,
    page?: number,
  ): Promise<Paginated<DirectoryReviewDTO>> {
    const listing = await this.loadLiveOr404(slug);
    const qb = this.reviews
      .createQueryBuilder('review')
      .where('review.listing_id = :listingId', { listingId: listing.id })
      .orderBy('review.created_at', 'DESC');
    // In-query so a page comes back full and `total` counts only visible
    // reviews — filtering after a fixed-size fetch would under-fill the page and
    // (under OFFSET) permanently skip the review just past a taken-down one.
    this.excludeModeratedReviews(qb, 'review.id');
    return paginate(qb, normalizePage(page), async (rows) => {
      const [authors, votedReviewIds] = await Promise.all([
        this.resolveReviewAuthors(rows),
        this.loadVotedReviewIds(rows, viewerUserId),
      ]);
      return rows.map((review) => ({
        ...toReviewDTO(
          review,
          review.reviewerId ? (authors.get(review.reviewerId) ?? null) : null,
        ),
        hasVoted: votedReviewIds.has(review.id),
      }));
    });
  }

  /**
   * Submit a review as the current member. The author's name/pronouns are
   * snapshotted from their profile at submit time so the review reads
   * consistently even if they later edit their profile.
   */
  async addReview(
    slug: string,
    userId: string,
    dto: CreateListingReviewDto,
  ): Promise<ReviewDTO> {
    const listing = await this.loadLiveOr404(slug);
    // BE-HSG-14: the owner cannot review their own listing. A five-star
    // self-review counted toward the public card's `rating` and the Safe Spaces
    // hero stats. The self-review case was already known here (the notification
    // below skips it) but was allowed through; the sibling surfaces have always
    // blocked the equivalent (`ListingEditSuggestionsService.submit` blocks the
    // owner, and a member cannot request a viewing on their own home).
    //
    // SEC-147: an active co-manager runs the listing as much as its owner
    // does, so they are refused with the same code. The Safe Spaces visit
    // tally already leaves co-managers out
    // (`SafeSpaceVisitsService`), and the star rating now matches it.
    const isReviewerCoManager =
      listing.ownerId !== userId &&
      (await this.dataSource.getRepository(ListingCoManager).exists({
        where: {
          listingId: listing.id,
          userId,
          status: ListingCoManagerStatus.Active,
        },
      }));
    if (listing.ownerId === userId || isReviewerCoManager) {
      throw new BadRequestException(
        codedErrorBody(
          LISTING_ERROR_CODE.REVIEW_OWN_LISTING,
          // The frontend's marketing error copy still matches this exact
          // sentence, so the wording stays as it was.
          'You cannot review your own listing',
        ),
      );
    }
    // The review photo is served by public photo reference, which 404s any
    // key outside `isPublicPhotoKey`. Nothing is stored yet, so such a key is
    // refused with its reason code before the insert.
    assertPublicPhotoKey(dto.photo, [], { isCopiedToSlotKind: true });
    const profile = await this.profiles.findOne({ where: { userId } });
    const reviewerName = profile
      ? `${profile.firstName} ${profile.lastName}`.trim()
      : 'A QueerPulse member';
    // SEC-160: a library photo of another kind (an avatar, a story cover) is
    // stored as a `listing-photo` copy, so the review's read rules apply to it.
    // ENG-747: copied last, right before the insert, so only the insert can
    // fail after it, and that failure removes the copy below.
    const photo = await this.slotPhotoKeys.adoptPhotoKeyForSlot(
      dto.photo ?? '',
      'listing-photo',
      userId,
    );
    let saved: ListingReview;
    try {
      saved = await this.reviews.save(
        this.reviews.create({
          listingId: listing.id,
          reviewerId: userId,
          reviewerName,
          byline: profile?.pronouns ?? '',
          stars: dto.stars,
          text: dto.text,
          // `''` is the "no photo" representation, matching every other image
          // field here; the global `StorageKeyOwnershipInterceptor` has already
          // normalised a resolved `/files/<key>` URL back to a bare key and
          // rejected any key the caller did not upload.
          photo,
          helpful: 0,
        }),
      );
    } catch (error) {
      // ENG-747: the review did not land (a duplicate answered 409 below, or
      // any other failed insert), so the copy made for it would stay as an
      // orphan with its crop row. Best effort, and the insert's own error
      // still decides the answer below.
      if (photo !== (dto.photo ?? '')) {
        await this.slotPhotoKeys.discardSlotPhotoCopies([photo]);
      }
      // One member gets one review per listing, guarded by the partial unique
      // index `UQ_listing_reviews_reviewer` (member reviews only). A duplicate
      // submit — a double-tap or a rating-spam attempt — surfaces as a clean 409
      // instead of a 500. Mirrors `SavedService.add`'s 23505 handling.
      if (isUniqueViolation(error, 'UQ_listing_reviews_reviewer')) {
        throw new ConflictException('You have already reviewed this listing.');
      }
      throw error;
    }
    // Tell the listing's owner about the new review (skip a self-review, and
    // listings with no real owner). Best-effort; deep-links to the business
    // detail page via `slug`. Actor is the reviewer, so a blocked/muted
    // reviewer is filtered by `NotificationsService.create`.
    if (listing.ownerId && listing.ownerId !== userId) {
      try {
        await this.notifications.create(
          listing.ownerId,
          NotificationType.ListingReview,
          { actorId: userId, source: 'listing', listingSlug: listing.slug },
          userId,
        );
      } catch {
        // Intentionally ignored — the review already committed.
      }
    }
    // The author is the current member: reuse the profile already loaded above
    // so the freshly-returned row is immediately clickable + shows their photo.
    return toReviewDTO(
      saved,
      profile
        ? {
            slug: profile.slug,
            avatarUrl: DirectoryService.publicAvatarUrl(profile),
          }
        : null,
    );
  }

  /**
   * The REVIEWER edits their own review.
   *
   * A member gets exactly one review per listing, enforced by
   * `UQ_listing_reviews_reviewer`. Without an edit path, that rule meant the
   * one review someone ever wrote about a place stood unchanged forever: a
   * complaint about a thing the business then fixed, a five-star note about
   * staff who have since left, a typo. The one-review rule is worth keeping,
   * and this is what makes it fair to keep.
   *
   * Gated on being the AUTHOR, and 403 rather than 404 when someone else's
   * review is targeted. The don't-leak-existence 404 that `loadOwnedOr404` uses
   * for listing refs is about a guessable, sequential id; a review id is a uuid
   * already published in the public detail payload, so there is no existence to
   * protect and a 403 says what actually happened.
   *
   * WHAT AN EDIT DOES TO AN OWNER REPLY, which is the interesting case:
   *
   *  - The reply is KEPT, always, and both its text and `ownerRepliedAt` are
   *    untouched. Clearing it on edit would hand the reviewer a delete button
   *    for the business's public response, usable by changing one character.
   *  - `editedAt` is stamped, and `ReviewDTO.isEditedAfterOwnerReply` goes true
   *    whenever it lands after `ownerRepliedAt`. Silence here is the real
   *    hazard: without it a reviewer could post something mild, collect a warm
   *    reply, then rewrite the review into an accusation, leaving the owner
   *    apparently replying agreeably to words they never saw. The page can now
   *    say the review changed after the reply, so a reader can weigh both.
   *  - Nothing is hidden and nothing is versioned. Keeping and displaying prior
   *    revisions of a review would mean publishing text a member has actively
   *    withdrawn, which on this platform is a worse failure than the ordering
   *    problem it would solve.
   *
   * The edit stamp is only applied when something ACTUALLY changed, so
   * re-saving an identical body cannot manufacture an "edited after the reply"
   * flag against an owner. A genuine one-character change still can, and that
   * is the honest reading: the review did change after the reply.
   *
   * The aggregate rating needs no maintenance here and that is by design. There
   * is no denormalized rating column on `listings`: every rating path
   * recomputes from the review rows themselves (`ratingFromReviews` on the
   * detail and safe-space reads, a grouped `COUNT`/`SUM` on the safe-spaces
   * hub), so changing `stars` on this row IS the aggregate update, and it
   * cannot drift from the reviews it summarises.
   */
  async updateReview(
    slug: string,
    reviewId: string,
    userId: string,
    dto: UpdateReviewDto,
  ): Promise<ReviewDTO> {
    const listing = await this.loadLiveOr404(slug);
    const review = await this.reviews.findOne({
      where: { id: reviewId, listingId: listing.id },
    });
    if (!review) {
      throw new NotFoundException('Review not found');
    }
    if (!review.reviewerId || review.reviewerId !== userId) {
      throw new ForbiddenException('You can only edit your own review');
    }

    // Trimmed for the same reason `replyToReview` trims: `@MinLength(1)` passes
    // a body of `" "`, which would store a review that renders as blank.
    const text = dto.text.trim();
    if (!text) {
      throw new BadRequestException('Review cannot be empty');
    }
    const photo = dto.photo ?? '';
    const previousPhoto = review.photo;
    // Same rule as `addReview`; the stored photo passes as it is, so a review
    // whose photo already fails to show can still be edited.
    assertPublicPhotoKey(photo, [previousPhoto], { isCopiedToSlotKind: true });
    // SEC-160: a library photo of another kind is stored as a
    // `listing-photo` copy; the photo the review already holds passes as it is.
    const storedPhoto = await this.slotPhotoKeys.adoptPhotoKeyForSlot(
      photo,
      'listing-photo',
      userId,
      [previousPhoto],
    );
    const isChanged =
      review.stars !== dto.stars ||
      review.text !== text ||
      previousPhoto !== storedPhoto;

    review.stars = dto.stars;
    review.text = text;
    review.photo = storedPhoto;
    if (isChanged) {
      review.editedAt = new Date();
    }
    let saved: ListingReview;
    try {
      saved = await this.reviews.save(review);
    } catch (error) {
      // ENG-747: the edit did not land, so a copy made for it is removed
      // (best effort) and the save's own error goes on unchanged.
      if (storedPhoto !== photo) {
        await this.slotPhotoKeys.discardSlotPhotoCopies([storedPhoto]);
      }
      throw error;
    }

    // The superseded object would otherwise keep serving from the bucket with
    // nothing referencing it. Best-effort and post-commit, mirroring
    // `ListingsService.deleteOrphanedObjects`: the row already committed, and a
    // stranded object is a storage cost rather than a correctness problem.
    // SEC-160: a previous photo of another kind predates copy on write and is
    // the member's own library photo, so it is left for the orphan sweep.
    if (
      previousPhoto &&
      previousPhoto !== storedPhoto &&
      planSlotPhotoAdoption(previousPhoto, 'listing-photo').action === 'keep'
    ) {
      await this.deleteOrphanedReviewPhoto(previousPhoto, saved.id);
    }

    const profile = await this.profiles.findOne({
      where: { userId },
      select: { slug: true, avatarUrl: true, photoVisible: true },
    });
    return toReviewDTO(
      saved,
      profile
        ? {
            slug: profile.slug,
            avatarUrl: DirectoryService.publicAvatarUrl(profile),
          }
        : null,
    );
  }

  /** Best-effort delete of a review photo no row references any more. Never
   * throws: the review write it follows has already committed.
   *
   * ENG-743: a `listing-photo` key can be a library photo the member also
   * shows on a listing, another review or a forum post, so it is deleted
   * only when the reference check finds nothing else holding it, and kept
   * when that check cannot run. */
  private async deleteOrphanedReviewPhoto(
    reference: string,
    reviewId: string,
  ): Promise<void> {
    try {
      const deletableReferences =
        await this.slotPhotoKeys.replacedPhotosSafeToDelete([reference]);
      for (const deletableReference of deletableReferences) {
        await this.storage.deleteObjectByReference(deletableReference);
      }
    } catch (error) {
      this.logger.warn(
        `Failed to delete superseded photo for review ${reviewId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /**
   * Mark a review helpful, as the current member. Idempotent: voting again
   * returns the same count rather than a 409.
   *
   * "One vote per member per review" is a DATABASE rule
   * (`UQ_listing_review_helpful_votes_voter`), not an application one, exactly
   * as "one review per member per listing" already is. A read-then-insert in
   * application code is two statements with a gap, and a double-tap on a slow
   * connection fits through it. The insert here is `ON CONFLICT DO NOTHING`, so
   * the second tap lands on the existing row, changes nothing, and still
   * answers with the current tally.
   *
   * The one rule the database cannot hold is the self-vote ban: `voter_id` here
   * against `reviewer_id` on another table is a cross-table predicate, which no
   * CHECK constraint can express. It is checked below, and both the entity and
   * the migration say so where a reader would look.
   *
   * `listing_reviews.helpful` is RECOMPUTED from `COUNT(*)`, not incremented,
   * inside the same transaction as the vote row. An increment is only correct
   * as long as no write is ever retried, replayed, or interleaved with a
   * withdrawal; a recount is right afterwards no matter what happened, and it
   * costs one index-only scan of a single review's votes.
   */
  async voteHelpful(
    slug: string,
    reviewId: string,
    userId: string,
  ): Promise<ReviewHelpfulDTO> {
    const review = await this.loadReviewForVote(slug, reviewId);
    if (review.reviewerId === userId) {
      throw new BadRequestException(
        'You cannot mark your own review as helpful',
      );
    }

    const helpful = await this.dataSource.transaction(async (manager) => {
      await this.lockReviewRow(manager, review.id);
      await manager
        .createQueryBuilder()
        .insert()
        .into(ListingReviewHelpfulVote)
        .values({ reviewId: review.id, voterId: userId })
        .orIgnore()
        .execute();
      return this.recountHelpful(manager, review.id);
    });

    return { reviewId: review.id, helpful, hasVoted: true };
  }

  /**
   * Withdraw a helpful vote. Also idempotent: withdrawing a vote that was never
   * cast deletes nothing and answers with the unchanged count.
   *
   * A vote with no way back is a worse control than no vote at all — the first
   * mis-tap would be permanent, and the count would slowly accumulate them.
   * It shares the recount with `voteHelpful` for exactly the same reason:
   * decrementing would be wrong the moment a delete removed no row.
   */
  async withdrawHelpfulVote(
    slug: string,
    reviewId: string,
    userId: string,
  ): Promise<ReviewHelpfulDTO> {
    const review = await this.loadReviewForVote(slug, reviewId);

    const helpful = await this.dataSource.transaction(async (manager) => {
      await this.lockReviewRow(manager, review.id);
      await manager.delete(ListingReviewHelpfulVote, {
        reviewId: review.id,
        voterId: userId,
      });
      return this.recountHelpful(manager, review.id);
    });

    return { reviewId: review.id, helpful, hasVoted: false };
  }

  /** Shared load for both vote paths: the listing must be live and visible, and
   * the review must belong to it, so a review id from one business can never be
   * voted on through another business's URL. */
  private async loadReviewForVote(
    slug: string,
    reviewId: string,
  ): Promise<ListingReview> {
    const listing = await this.loadLiveOr404(slug);
    const review = await this.reviews.findOne({
      where: { id: reviewId, listingId: listing.id },
      select: { id: true, reviewerId: true },
    });
    if (!review) {
      throw new NotFoundException('Review not found');
    }
    return review;
  }

  /**
   * Take a write lock on the review row, as the FIRST statement of both vote
   * transactions.
   *
   * Without it the recount is subtly wrong under concurrency, and the unique
   * index does not save it. Two members voting on the same review at the same
   * time insert two DIFFERENT rows, so neither conflicts; each then runs its
   * own `COUNT(*)`, and under READ COMMITTED neither sees the other's
   * uncommitted row. Both compute 1, both write `helpful = 1`, and the column
   * ends up one short of the two rows it claims to count. Locking the review
   * first makes the second transaction wait, so its count runs against a
   * snapshot that already includes the first vote.
   *
   * Taken on the same row by both paths and always before any write, so there
   * is one lock-acquisition order and no deadlock between a vote and a
   * withdrawal. The row is held only for the two statements that follow.
   */
  private async lockReviewRow(
    manager: EntityManager,
    reviewId: string,
  ): Promise<void> {
    await manager.findOne(ListingReview, {
      where: { id: reviewId },
      select: { id: true },
      lock: { mode: 'pessimistic_write' },
    });
  }

  /** Recompute `listing_reviews.helpful` from the vote rows and return it. Runs
   * inside the caller's transaction, after `lockReviewRow`, so the tally and
   * the rows it counts are never observable apart and cannot race a sibling
   * vote on the same review. */
  private async recountHelpful(
    manager: EntityManager,
    reviewId: string,
  ): Promise<number> {
    const helpful = await manager.count(ListingReviewHelpfulVote, {
      where: { reviewId },
    });
    await manager.update(ListingReview, { id: reviewId }, { helpful });
    return helpful;
  }

  /**
   * Verified + removed safe spaces for the public Safe Spaces page. Only
   * `status = live` listings whose `safeSpaceStatus <> none` surface. Ratings
   * come from real reviews; `stats` feeds the page's hero numbers.
   *
   * A space whose badge is SUSPENDED appears in neither list and in no count.
   * It is not verified: three members flagged it (or a moderator paused it) and
   * a review is open, so listing it under "verified" would republish the exact
   * claim the suspension withdrew. It is not removed either: nothing was taken
   * away, and putting it in the removed column would say the review had already
   * concluded against the venue. So it steps out of the hub for the duration
   * and steps back in, unchanged, when the review closes. Its own page still
   * resolves and says a review is open (`getSafeSpaceBySlug`).
   */
  async listSafeSpaces(): Promise<SafeSpaceListDTO> {
    const allRows = await this.listings.find({
      where: {
        status: ListingStatus.Live,
        safeSpaceStatus: Not(SafeSpaceStatus.None),
        // Filtered here rather than after the fetch, so the hub's hero
        // numbers (`stats.verified`, `stats.removed`, `stats.reviews`, all
        // derived from these rows below) count only spaces someone could
        // still walk into. A safe space that shut for good is not a safe
        // space you can go to, and a removed one that also shut is doubly
        // not. A paused listing is likewise not on offer.
        ...DirectoryService.PUBLICLY_LISTED,
      },
      order: { name: 'ASC' },
      take: DEFAULT_LIST_LIMIT,
    });
    const listedRows = await this.dropModeratedListings(allRows);
    // ONE query for every badge on the page, then a set difference. Dropping
    // the suspended spaces HERE, before anything is derived from `rows`, is
    // what makes the rest of this method honest for free: the rating aggregate
    // below never asks about them, the loop never builds a card for them, and
    // `stats.verified` / `stats.reviews` cannot count a space the platform has
    // stopped vouching for.
    const suspendedBadges = await this.suspendedBadgeListingIds(listedRows);
    const rows = listedRows.filter(
      (listing) => !suspendedBadges.has(listing.id),
    );
    // The card's rating only needs a per-listing COUNT + AVG of stars (never the
    // review bodies), so aggregate in ONE grouped query — O(verified listings),
    // not O(reviews). This stays bounded no matter how large the review corpus
    // grows, unlike loading every verified listing's full review rows. COUNT/SUM
    // come back as bigint strings; we recompute the score with the SAME
    // `sum / count` arithmetic `ratingFromReviews` uses so the numbers are
    // byte-identical to fetching the rows.
    const verifiedListings = rows.filter(
      (listing) => listing.safeSpaceStatus === SafeSpaceStatus.Verified,
    );
    const ratingByListingId = new Map<
      string,
      { count: number; starSum: number }
    >();
    if (verifiedListings.length > 0) {
      const ratingsQb = this.reviews
        .createQueryBuilder('review')
        .select('review.listing_id', 'listingId')
        .addSelect('COUNT(*)', 'reviewCount')
        .addSelect('SUM(review.stars)', 'starSum')
        .where('review.listing_id IN (:...verifiedListingIds)', {
          verifiedListingIds: verifiedListings.map((listing) => listing.id),
        })
        .groupBy('review.listing_id');
      // Keep the safe-space card rating consistent with the detail page: a
      // taken-down review must not count toward the COUNT/AVG here either.
      this.excludeModeratedReviews(ratingsQb, 'review.id');
      const ratingRows = await ratingsQb.getRawMany<{
        listingId: string;
        reviewCount: string;
        starSum: string;
      }>();
      for (const ratingRow of ratingRows) {
        ratingByListingId.set(ratingRow.listingId, {
          count: Number(ratingRow.reviewCount),
          starSum: Number(ratingRow.starSum),
        });
      }
    }

    const verified: SafeSpaceCardDTO[] = [];
    const removed: RemovedSpaceCardDTO[] = [];
    let reviewTotal = 0;
    // The newest badge date on the page, so the hub can say when this list was
    // last checked instead of printing a hardcoded month. Taken over VERIFIED
    // rows only: a removed space's date records when its badge was last good,
    // which is the opposite of evidence that the list is current. `date`
    // columns arrive as `YYYY-MM-DD`, which sorts lexicographically, so a
    // string comparison is the whole of the arithmetic.
    let lastReVerifiedAt: string | null = null;
    for (const listing of rows) {
      if (listing.safeSpaceStatus === SafeSpaceStatus.Verified) {
        const reVerifiedAt = listing.safeSpaceReVerifiedAt;
        if (
          reVerifiedAt &&
          (!lastReVerifiedAt || reVerifiedAt > lastReVerifiedAt)
        ) {
          lastReVerifiedAt = reVerifiedAt;
        }
        // `toSafeSpaceCard` derives `rating`/`reviews` from the passed array;
        // we feed it `[]` (yielding the score '0' / count 0 baseline) and then
        // overwrite exactly those two fields from the aggregate. No other card
        // field depends on reviews, so this reproduces the row-fetch result.
        const card = toSafeSpaceCard(listing, []);
        const rating = ratingByListingId.get(listing.id);
        if (rating) {
          card.rating = (rating.starSum / rating.count).toFixed(1);
          card.reviews = rating.count;
          reviewTotal += rating.count;
        }
        verified.push(card);
      } else {
        removed.push(toRemovedSpaceCard(listing));
      }
    }
    return {
      verified,
      removed,
      stats: {
        verified: verified.length,
        reviews: reviewTotal,
        removed: removed.length,
        lastReVerifiedAt,
      },
    };
  }

  /** One safe space (verified or removed) by slug. 404 unless live + safe.
   *
   * Like `getDirectoryBySlug`, this detail read deliberately keeps resolving
   * for a permanently closed business: the vouches and the verification
   * narrative are a record of what that space was, and the page is where a
   * link to it lands. The safe-spaces LIST (`listSafeSpaces`) is where the
   * exclusion belongs, and it is applied there.
   *
   * An owner-PAUSED listing is the opposite case and does 404 here, for the
   * same reason it does on the directory detail: the owner asked for the
   * listing not to be shown, and a safe-space page is still the listing being
   * shown. Nothing is deleted; unhiding brings the page straight back. */
  async getSafeSpaceBySlug(slug: string): Promise<AnySafeSpaceDetailDTO> {
    const listing = await this.listings.findOne({
      where: { slug, status: ListingStatus.Live, isHiddenByOwner: false },
    });
    if (
      !listing ||
      listing.safeSpaceStatus === SafeSpaceStatus.None ||
      isAdultListing(listing.cats)
    ) {
      throw new NotFoundException('Safe space not found');
    }
    await this.assertNotModerated(slug);
    if (listing.safeSpaceStatus === SafeSpaceStatus.Removed) {
      return toRemovedSpaceDetail(listing);
    }
    // Bounded like `getDirectoryBySlug`: the safe-space card derives its rating
    // aggregate from this same array, so the cap sits above any real listing's
    // review count rather than truncating to a short preview.
    const allReviews = await this.reviews.find({
      where: { listingId: listing.id },
      order: { createdAt: 'DESC' },
      take: DEFAULT_LIST_LIMIT,
    });
    const reviews = await this.dropModeratedReviews(allReviews);
    const memberVouches = await this.loadSafeSpaceMemberVouches(listing.id);
    // The page a suspended space's own link still lands on. It keeps
    // resolving (the vouches and the verification narrative are a record of
    // what happened, and the review has not concluded), and it says so:
    // `isBadgeSuspended` is the field the page has to read before it renders
    // a badge.
    const suspendedBadges = await this.suspendedBadgeListingIds([listing]);
    return toSafeSpaceDetail(
      listing,
      reviews,
      memberVouches,
      suspendedBadges.has(listing.id),
    );
  }

  // Shared detail-page load for `getDirectoryBySlug`, `listReviews` and
  // `addReview`. Gates on the MODERATION status and on the owner's own pause.
  //
  // The permanently-closed exclusion is deliberately NOT applied here: it
  // belongs to the list reads, and folding it in would 404 the detail page and
  // the review history of every business that ever closed.
  //
  // `isHiddenByOwner` IS applied, and the difference is the point. A closure is
  // news about a business that readers arrived here looking for; a pause is the
  // owner asking not to be shown, and honouring that halfway (findable by
  // direct link, just not by browsing) would not be honouring it. Nothing is
  // deleted: the reviews, photos and history all sit untouched behind the 404,
  // and unhiding restores the page exactly as it was. The owner reaches their
  // own paused listing through the owner-scoped `GET /listings/:ref`.
  private async loadLiveOr404(slug: string): Promise<Listing> {
    const listing = await this.listings.findOne({
      where: { slug, status: ListingStatus.Live, isHiddenByOwner: false },
    });
    if (!listing) {
      throw new NotFoundException('Listing not found');
    }
    await this.assertNotModerated(slug);
    return listing;
  }

  // 404s a taken-down listing on the public detail/review paths — same
  // don't-leak-existence posture as an in-review listing. Shared chokepoint for
  // `getDirectoryBySlug`, `listReviews`, `addReview`, and `getSafeSpaceBySlug`.
  private async assertNotModerated(slug: string): Promise<void> {
    const states = await this.contentModeration.statesForAnyType(
      DirectoryService.SUBJECT_TYPES,
      [slug],
    );
    const state = states.get(slug);
    if (state && (state.hidden || state.removed)) {
      throw new NotFoundException('Listing not found');
    }
  }
}
