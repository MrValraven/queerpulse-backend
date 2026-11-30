import { CommunityKind } from './entities/community.entity';

/**
 * The web path of a community or book club page. Server-built links (push
 * deep links, activity rows, notification links) go through here so a book
 * club always lands on `/book-club/`. The frontend mirror is `communityHref`
 * and `communityPostHref` in `routeMap.ts`.
 */
export function communityPathFor(kind: CommunityKind, slug: string): string {
  const pathPrefix =
    kind === CommunityKind.BookClub ? '/book-club' : '/community';
  return `${pathPrefix}/${slug}`;
}

/** The web path of one post on a community or book club page. */
export function communityPostPathFor(
  kind: CommunityKind,
  slug: string,
  postId: string,
): string {
  return `${communityPathFor(kind, slug)}/post/${postId}`;
}
