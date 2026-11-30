import type { CommunityCardDTO } from '../communities/community-response';
import { CommunityKind } from '../communities/entities/community.entity';
import type { MemberCard } from '../profiles/profile-response';
import {
  communityToResult,
  memberToResult,
  topicToResult,
} from './search-response';

describe('topicToResult', () => {
  it('carries the post count as a number so the client can phrase it in the member language (PRD-327)', () => {
    const result = topicToResult({ tag: 'pride', totalPosts: 347 });

    expect(result).toEqual({
      type: 'topic',
      slug: 'pride',
      name: '#pride',
      sub: '347 posts',
      postCount: 347,
    });
  });

  it('keeps a zero count as a number', () => {
    const result = topicToResult({ tag: 'quiet', totalPosts: 0 });

    expect(result.postCount).toBe(0);
    expect(result.sub).toBe('0 posts');
  });
});

describe('communityToResult', () => {
  const COMMUNITY_CARD = {
    slug: 'page-turners',
    name: 'Page Turners',
    kind: CommunityKind.Community,
    type: 'social',
    memberCount: 12,
  } as CommunityCardDTO;

  it('labels a community result with its kind', () => {
    const result = communityToResult({
      ...COMMUNITY_CARD,
      kind: CommunityKind.BookClub,
    });

    expect(result.type).toBe('community');
    expect(result.kind).toBe('book_club');
  });

  it('labels a plain community result with the community kind', () => {
    expect(communityToResult(COMMUNITY_CARD).kind).toBe('community');
  });
});

describe('memberToResult', () => {
  it('leaves kind off a member result', () => {
    const card = {
      slug: 'ana',
      firstName: 'Ana',
      lastName: 'Silva',
      tagline: null,
      location: null,
      avatarUrl: null,
    } as unknown as MemberCard;

    expect(memberToResult(card)).not.toHaveProperty('kind');
  });
});
