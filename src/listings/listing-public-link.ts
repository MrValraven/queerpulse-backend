import { ContentModerationService } from '../content-moderation/content-moderation.service';
import { LISTING_MODERATION_SUBJECT } from '../content-moderation/moderation-subject';
import {
  Listing,
  ListingOperatingState,
  ListingStatus,
} from './entities/listing.entity';
import { isAdultListing } from './listing-categories';

/**
 * ENG-742. Whether a public link to a listing lands on a page the public
 * directory actually shows, as ONE rule for the three places that need it:
 * the moved banner's successor link (`DirectoryService.resolveMovedToListing`),
 * the operating-state save that records that successor
 * (`ListingsService.successorRefusal`), and the editor's picker of successors
 * (`ListingsService.listMovedToCandidates`). Before this file the save
 * accepted successors the banner then silently dropped.
 */

/** The content-moderation subject types a listing takedown is filed under,
 *  the ones `LISTING_MODERATION_SUBJECT` reads. */
export const LISTING_MODERATION_SUBJECT_TYPES: readonly string[] =
  LISTING_MODERATION_SUBJECT.subjectTypes;

/** The columns the rule reads; every caller's select must include them. */
export type PublicLinkFields = Pick<
  Listing,
  'slug' | 'status' | 'operatingState' | 'isHiddenByOwner' | 'cats'
>;

/** Same as `PublicLinkFields`, as a TypeORM `select` list. */
export const PUBLIC_LINK_COLUMNS: (keyof PublicLinkFields)[] = [
  'slug',
  'status',
  'operatingState',
  'isHiddenByOwner',
  'cats',
];

/**
 * The slugs among `slugs` that carry a moderator takedown (hidden or removed)
 * under either listing subject type.
 */
export async function takenDownListingSlugs(
  contentModeration: ContentModerationService,
  slugs: readonly string[],
): Promise<Set<string>> {
  const takenDownRows = await LISTING_MODERATION_SUBJECT.takenDownAmong(
    contentModeration,
    slugs.map((slug) => ({ slug })),
  );
  return new Set([...takenDownRows].map((row) => row.slug));
}

/**
 * The rule itself: live, shown by its owner, still trading (a permanently
 * closed business leaves browse, search and the map), outside the 18+
 * category (every public directory read leaves those out), and not taken
 * down by a moderator.
 */
export function isPubliclyLinkableListing(
  listing: PublicLinkFields,
  takenDownSlugs: ReadonlySet<string>,
): boolean {
  return (
    listing.status === ListingStatus.Live &&
    !listing.isHiddenByOwner &&
    listing.operatingState !== ListingOperatingState.PermanentlyClosed &&
    !isAdultListing(listing.cats) &&
    !takenDownSlugs.has(listing.slug)
  );
}

/** The rows of `listings` that pass `isPubliclyLinkableListing`, with one
 *  takedown lookup for the whole batch. */
export async function publiclyLinkableListings<
  ListingLike extends PublicLinkFields,
>(
  contentModeration: ContentModerationService,
  listings: ListingLike[],
): Promise<ListingLike[]> {
  if (!listings.length) return listings;
  const takenDownSlugs = await takenDownListingSlugs(
    contentModeration,
    listings.map((listing) => listing.slug),
  );
  return listings.filter((listing) =>
    isPubliclyLinkableListing(listing, takenDownSlugs),
  );
}
