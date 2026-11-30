import { BadRequestException } from '@nestjs/common';
import {
  BOOK_CLUB_CANNOT_BE_FEATURED_CODE,
  BOOK_CLUB_NOW_READING_REQUIRED_CODE,
  BOOK_CLUB_NO_SPACES_CODE,
  COMMUNITY_KIND_FILTER_ANY,
  COMMUNITY_KIND_INVALID_CODE,
  COMMUNITY_KIND_INVALID_MESSAGE,
  bookClubCannotBeFeaturedError,
  bookClubNoSpacesError,
  bookClubNowReadingRequiredError,
  isBookClub,
  parseCommunityKindFilter,
} from './community-kind';
import { CommunityKind } from './entities/community.entity';

function captureError(action: () => unknown): unknown {
  try {
    action();
  } catch (thrown) {
    return thrown;
  }
  throw new Error('The action was expected to throw and returned normally');
}

describe('parseCommunityKindFilter', () => {
  it('defaults a missing kind to community', () => {
    expect(parseCommunityKindFilter(undefined)).toBe(CommunityKind.Community);
  });

  it.each(['community', 'book_club', 'any'])('accepts %s', (rawKind) => {
    expect(parseCommunityKindFilter(rawKind)).toBe(rawKind);
  });

  it('exposes the any value as a constant', () => {
    expect(COMMUNITY_KIND_FILTER_ANY).toBe('any');
  });

  it.each(['', 'Book_Club', 'book-club', 'club'])(
    'refuses %p with community_kind_invalid',
    (rawKind) => {
      const thrown = captureError(() => parseCommunityKindFilter(rawKind));
      expect(thrown).toBeInstanceOf(BadRequestException);
      expect((thrown as BadRequestException).getResponse()).toEqual({
        message: COMMUNITY_KIND_INVALID_MESSAGE,
        code: COMMUNITY_KIND_INVALID_CODE,
      });
      expect(COMMUNITY_KIND_INVALID_CODE).toBe('community_kind_invalid');
    },
  );
});

describe('book club refusals', () => {
  it('names the cause of every book club refusal', () => {
    expect(bookClubNowReadingRequiredError().getStatus()).toBe(400);
    expect(bookClubNowReadingRequiredError().getResponse()).toEqual({
      message: 'Add the book your club is reading',
      code: BOOK_CLUB_NOW_READING_REQUIRED_CODE,
    });
    expect(BOOK_CLUB_NOW_READING_REQUIRED_CODE).toBe(
      'book_club_now_reading_required',
    );
    expect(bookClubNoSpacesError().getStatus()).toBe(409);
    expect(bookClubNoSpacesError().getResponse()).toEqual({
      message: "Book clubs can't have spaces",
      code: BOOK_CLUB_NO_SPACES_CODE,
    });
    expect(BOOK_CLUB_NO_SPACES_CODE).toBe('book_club_no_spaces');
    expect(bookClubCannotBeFeaturedError().getStatus()).toBe(409);
    expect(bookClubCannotBeFeaturedError().getResponse()).toMatchObject({
      code: BOOK_CLUB_CANNOT_BE_FEATURED_CODE,
    });
    expect(BOOK_CLUB_CANNOT_BE_FEATURED_CODE).toBe(
      'book_club_cannot_be_featured',
    );
  });
});

describe('isBookClub', () => {
  it('is true for a book club and false for a community', () => {
    expect(isBookClub({ kind: CommunityKind.BookClub })).toBe(true);
    expect(isBookClub({ kind: CommunityKind.Community })).toBe(false);
  });
});
