import {
  DIRECTORY_PARTNER_NOTE_MAX,
  directoryPartnerError,
  type DirectoryPartnerPublicState,
} from './directory-partners.constants';
import type { Listing } from './entities/listing.entity';
import {
  type ListingReadRow,
  listingReadFailingFacts,
} from './listing-read-surfaces';

/** Trims a partner note and stores a blank one as null. The length is counted
 *  in code points after trimming, which matches Postgres `varchar(140)`.
 *  Throws `note_too_long` past the limit. */
export function normalizePartnerNote(
  note: string | null | undefined,
): string | null {
  const trimmedNote = note?.trim();
  if (!trimmedNote) {
    return null;
  }
  if (Array.from(trimmedNote).length > DIRECTORY_PARTNER_NOTE_MAX) {
    throw directoryPartnerError('note_too_long');
  }
  return trimmedNote;
}

/** Whether a requested order names every current id exactly once. Ids are
 *  compared lowercase, the form Postgres hands a uuid back in. */
export function listsEveryIdOnce(
  currentIds: string[],
  requestedIds: string[],
): boolean {
  if (currentIds.length !== requestedIds.length) {
    return false;
  }
  const requestedSet = new Set(requestedIds.map((id) => id.toLowerCase()));
  return (
    requestedSet.size === requestedIds.length &&
    currentIds.every((id) => requestedSet.has(id.toLowerCase()))
  );
}

/**
 * Why a picked listing does or does not show in the partner row. The facts
 * are the `partnerPublicState` row of `LISTING_READ_SURFACES`, the admin's
 * view of the `directoryPartners` row the partner read applies. The first
 * matching reason wins: not live, closed for good, hidden by the owner,
 * moderated, then 18+. A temporarily closed or moved listing still shows, as
 * it does in the grid.
 */
export function partnerPublicStateOf(
  listing: Pick<
    Listing,
    'status' | 'operatingState' | 'isHiddenByOwner' | 'cats'
  >,
  isModerated: boolean,
): DirectoryPartnerPublicState {
  // The takedown answer arrives as `isModerated`, so the row's `slug` is
  // never read.
  const failingFacts = listingReadFailingFacts(
    'partnerPublicState',
    listing as ListingReadRow<'partnerPublicState'>,
    isModerated,
  );
  if (failingFacts.includes('live')) {
    return 'not_live';
  }
  if (failingFacts.includes('trading')) {
    return 'closed_for_good';
  }
  if (failingFacts.includes('shown')) {
    return 'hidden_by_owner';
  }
  if (failingFacts.includes('takedown')) {
    return 'moderated';
  }
  if (failingFacts.includes('adult')) {
    return 'adult_only';
  }
  return 'showing';
}
