import { BadRequestException, ConflictException } from '@nestjs/common';
import { Community, CommunityKind } from './entities/community.entity';

/**
 * What a listing asks for: one kind, or both. A request that names no kind
 * lists communities only, so book clubs stay out of every community grid.
 */
export type CommunityKindFilter = CommunityKind | 'any';

/** The filter value that keeps both kinds in a listing. */
export const COMMUNITY_KIND_FILTER_ANY = 'any';

/** Machine reason code for a book club saved with no book. */
export const BOOK_CLUB_NOW_READING_REQUIRED_CODE =
  'book_club_now_reading_required';
export const BOOK_CLUB_NOW_READING_REQUIRED_MESSAGE =
  'Add the book your club is reading';

/** Machine reason code for a space asked of a book club. */
export const BOOK_CLUB_NO_SPACES_CODE = 'book_club_no_spaces';
export const BOOK_CLUB_NO_SPACES_MESSAGE = "Book clubs can't have spaces";

/** Machine reason code for a listing `kind` outside the three accepted values. */
export const COMMUNITY_KIND_INVALID_CODE = 'community_kind_invalid';
export const COMMUNITY_KIND_INVALID_MESSAGE =
  'kind must be community, book_club or any';

/**
 * Machine reason code for featuring a book club. The communities hub hero
 * lists communities only, so a featured book club would blank it.
 */
export const BOOK_CLUB_CANNOT_BE_FEATURED_CODE = 'book_club_cannot_be_featured';
export const BOOK_CLUB_CANNOT_BE_FEATURED_MESSAGE =
  "Book clubs can't be featured on the communities hub";

/** The 400 a book club create or patch answers with when no book is left. */
export function bookClubNowReadingRequiredError(): BadRequestException {
  return new BadRequestException({
    message: BOOK_CLUB_NOW_READING_REQUIRED_MESSAGE,
    code: BOOK_CLUB_NOW_READING_REQUIRED_CODE,
  });
}

/** The 409 a space request, space create or spaces switch on a book club answers with. */
export function bookClubNoSpacesError(): ConflictException {
  return new ConflictException({
    message: BOOK_CLUB_NO_SPACES_MESSAGE,
    code: BOOK_CLUB_NO_SPACES_CODE,
  });
}

/** The 400 a listing answers with when `kind` is not a known value. */
export function communityKindInvalidError(): BadRequestException {
  return new BadRequestException({
    message: COMMUNITY_KIND_INVALID_MESSAGE,
    code: COMMUNITY_KIND_INVALID_CODE,
  });
}

/** The 409 an admin gets for featuring a book club. */
export function bookClubCannotBeFeaturedError(): ConflictException {
  return new ConflictException({
    message: BOOK_CLUB_CANNOT_BE_FEATURED_MESSAGE,
    code: BOOK_CLUB_CANNOT_BE_FEATURED_CODE,
  });
}

/**
 * Reads the `kind` query value of a listing. A missing value lists
 * communities only. Anything outside `community`, `book_club` and `any`
 * (including an empty string and a different casing) throws the coded 400.
 */
export function parseCommunityKindFilter(
  rawKind: string | undefined,
): CommunityKindFilter {
  if (rawKind === undefined) return CommunityKind.Community;
  if (rawKind === COMMUNITY_KIND_FILTER_ANY) return COMMUNITY_KIND_FILTER_ANY;
  const knownKinds: readonly string[] = Object.values(CommunityKind);
  if (!knownKinds.includes(rawKind)) throw communityKindInvalidError();
  return rawKind as CommunityKind;
}

/** Whether a community row is a book club. */
export function isBookClub(community: Pick<Community, 'kind'>): boolean {
  return community.kind === CommunityKind.BookClub;
}
