import { CommunityKind } from './entities/community.entity';
import { communityPathFor, communityPostPathFor } from './community-paths';

describe('communityPathFor', () => {
  it('builds a community path', () => {
    expect(communityPathFor(CommunityKind.Community, 'trans-joy')).toBe(
      '/community/trans-joy',
    );
  });

  it('builds a book club path', () => {
    expect(
      communityPathFor(CommunityKind.BookClub, 'queer-graphic-novel-book-club'),
    ).toBe('/book-club/queer-graphic-novel-book-club');
  });
});

describe('communityPostPathFor', () => {
  it('builds a book club post path', () => {
    expect(
      communityPostPathFor(
        CommunityKind.BookClub,
        'queer-graphic-novel-book-club',
        'post-7',
      ),
    ).toBe('/book-club/queer-graphic-novel-book-club/post/post-7');
  });

  it('builds a community post path', () => {
    expect(
      communityPostPathFor(CommunityKind.Community, 'trans-joy', 'post-7'),
    ).toBe('/community/trans-joy/post/post-7');
  });
});
