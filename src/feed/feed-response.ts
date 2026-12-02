import { toImageUrl, toImageUrlByReference } from '../common/image-url';
import { eventCoverPhotoReference } from '../storage/public-media-reference';
import { MemberRef } from '../common/member-ref';
import { toPlainTextExcerpt } from '../communities/community-plain-text';
import { CommunityPost } from '../communities/entities/community-post.entity';
import {
  Community,
  CommunityKind,
} from '../communities/entities/community.entity';
import { communityPostPathFor } from '../communities/community-paths';
import { Event } from '../events/entities/event.entity';
import { ForumThread } from '../forum/entities/forum-thread.entity';
import { matchNeighbourhood } from '../profiles/neighbourhoods';
import {
  photoFramingBeside,
  type MemberPhotoFraming,
} from '../profiles/member-photo-framing';
import { Profile, ProfileVisibility } from '../users/entities/profile.entity';
import {
  findCinemaShareLinkMatch,
  postTextWithoutCinemaShareLink,
} from '../cinema/cinema-share-link';
import type { CinemaNewFilmsGroup } from '../cinema/cinema-feed-source.service';
import type { CinemaTitleCard } from '../cinema/cinema-response';
import {
  findStudioShareLinkMatch,
  postTextWithoutStudioShareLink,
} from '../studio/studio-share-link';
import { markdownLitePlainText } from '../communities/markdown-lite-plain-text';

// ── Frontend-contract shapes ─────────────────────────────────────────────
// Mirror `AuthorSummary`/`FeedItem`/`FeedItemType` from the frontend's
// `shared/contracts/contracts.ts` field-for-field. Kept local to `feed` (not
// `src/common`) — same idiom as `src/forum/forum-response.ts`, which notes no
// shared `AuthorSummary` mapper exists yet.

/**
 * PRD-107 adds `article`: a published magazine piece. The magazine was the one
 * thing the desk ships that never reached the home screen, so a piece an
 * editor commissioned, edited and published was invisible to every member who
 * did not go looking for it.
 *
 * `cinema_new_films` is the "New on Cinema" group: one Lisbon day of first
 * publishes, shown as a single card.
 */
export type FeedItemType =
  | 'community_post'
  | 'forum_thread'
  | 'gathering'
  | 'new_member'
  | 'article'
  | 'cinema_new_films';

export interface AuthorSummary {
  handle: string;
  displayName: string;
  pronouns: string | null;
  avatarUrl: string | null;
  /** PRD-507. Set when the member's account is paused, suspended or in the
   *  deletion grace: `handle` and `displayName` are empty and the client
   *  renders its "[deactivated member]" label. */
  isInactiveMember?: true;
}

/**
 * Unlike `forum-response.ts#toAuthorSummary` (which falls back to a
 * placeholder because `ForumThreadResponse.author` is non-nullable),
 * `FeedItem.actor` in `contracts.ts` IS nullable — so an unresolved author
 * maps straight to `null` here, no placeholder needed.
 */
export function toAuthorSummary(
  ref: MemberRef | null | undefined,
): AuthorSummary | null {
  if (!ref) return null;
  return {
    handle: ref.slug,
    displayName: `${ref.firstName} ${ref.lastName}`.trim(),
    pronouns: ref.pronouns,
    // `ref.avatarUrl` is already `photoVisible`-gated at its single source
    // (`toMemberRef`), so a member who hid their photo arrives here with a
    // `null` avatar and it stays null — the gate isn't re-applied here because
    // this shape has no `photoVisible`/viewer signal to re-derive it from.
    avatarUrl: toImageUrl(ref.avatarUrl),
    ...(ref.isInactiveMember ? { isInactiveMember: true as const } : {}),
  };
}

/**
 * Why this item is in the member's feed (SOC-04). Mirrors `FeedReason` in
 * `feed-affinity.ts`, which is where the precedence is defined. Present on
 * the "All" tab, where ranking runs; omitted elsewhere, where the tab itself
 * is already the explanation.
 */
export type FeedItemReason = 'membership' | 'connection' | 'topic' | 'recent';

/**
 * The interaction state that lets a feed card act instead of only link out
 * (SOC-04). `reactionCount` and `myReaction` are the flat `like` counter
 * `POST /community-posts/:id/like` maintains, so the optimistic update on the
 * card and the number the server returns are counting the same thing. Carried
 * for `community_post`; `replyCount` is also carried for `forum_thread`,
 * which already stores it on the row.
 *
 * FEED-LIKE: `reactionCount` and `myReaction` are also carried on
 * `forum_thread`, where they mirror the opening post's `vote_count` and the
 * viewer's own upvote on it (`'like'` or null). See `opPostId` on `FeedItem`
 * for the id the card upvotes through.
 */
/** A source a member can turn down in their own feed (SOC-18). `name` is
 *  carried so the card's menu and the managed list can say what is being
 *  quieted without a second lookup. Null for an item with no community or
 *  thread behind it (a flat post, a global new-member row). `parentName` is
 *  the community's own parent when `name` names a space, so the card labels
 *  it "Parent, Space" (for example "Bristol Queer Collective, Photography");
 *  null for a top-level community and always null for a `forum_thread`
 *  source, which names the thread itself. */
export interface FeedItemSource {
  kind: 'community' | 'forum_thread' | 'cinema';
  id: string;
  name: string;
  parentName: string | null;
}

export interface FeedItemSignals {
  /** Present on every tab: muting is a reader's preference, not a ranking
   *  concept, so it is offered wherever the card is. */
  source?: FeedItemSource | null;
  reason?: FeedItemReason;
  /** The community, person or topic named by `reason`, ready to render.
   *  Null for `recent`, and for a reason whose subject didn't resolve. */
  reasonSubject?: string | null;
  reactionCount?: number;
  replyCount?: number;
  /** The viewer's OWN reaction key, or null. See `FeedInteractionsService`. */
  myReaction?: string | null;
}

export interface FeedItem extends FeedItemSignals {
  id: string;
  type: FeedItemType;
  createdAt: string;
  title: string;
  summary: string;
  link: string;
  /** `community_post` cards only: the kind of the community the post sits
   *  in (`community` or `book_club`), so the card can label it. Null for a
   *  flat post with no community, and undefined on every other item type. */
  communityKind?: CommunityKind | null;
  actor: AuthorSummary | null;
  // `new_member` (People tab) enrichment the member card renders — omitted
  // (undefined) for every other item type. `neighbourhood` HONOURS the
  // member's privacy choices exactly as `toMemberCard` does: it is null unless
  // the profile is `open` AND the member left `hoodVisible` on, and it carries
  // the COARSENED neighbourhood (`matchNeighbourhood`), never the raw exact
  // location — so the feed can't leak a location the profile detail
  // deliberately hides or coarsens. `interests` are the member's public
  // `tags` (ungated, same as `toProfileCard`).
  neighbourhood?: string | null;
  interests?: string[];
  /**
   * `new_member` only (both the global source and the community one): how
   * many of the VIEWER's accepted connections are also accepted connections
   * of this member, so the card can offer "3 mutual connections" as a reason
   * to reach out. Computed for a whole page in one query
   * (`FeedService.mutualConnectionCounts`), excluding anyone blocked either
   * way relative to the viewer. Zero is a real answer (nobody in common);
   * undefined means the count was not computed (no signed-in viewer) and is
   * always undefined on every other item type.
   */
  mutualConnectionCount?: number;
  /**
   * `new_member` only (both the global source and the community one): the
   * member's public interests (their `profiles.tags`, the same list the
   * global source sends as `interests`) that the VIEWER's own profile also
   * lists, so the card can show them first and say "You both like X".
   * Matched trimmed and case-insensitively, returned in the member's order
   * and in the member's own spelling (`interestsInCommon`). An empty array is
   * a real answer (nothing shared); undefined means it was not computed (no
   * signed-in viewer) and is always undefined on every other item type.
   */
  sharedInterests?: string[];
  /**
   * `new_member` only (both the global source and the community one): where
   * the member's photo sits in the tall portrait and how far it is zoomed.
   * Gated through `photoFramingBeside` on the emitted `actor.avatarUrl`, so it
   * is null whenever that avatar is null: a hidden photo, a stored value
   * `toImageUrl` refuses, or an inactive-member stand-in. Null also means the
   * photo was never framed. Undefined on every other item type.
   */
  photoFraming?: MemberPhotoFraming | null;
  /**
   * A plain-text preview of the item's own body (PRD-167). Carried for
   * `forum_thread`, whose card used to be the only one in the feed with no
   * content preview at all: members had to decide whether to open a thread
   * from its title alone, which made threads the least clickable thing on the
   * home screen. Null when the thread's opening post could not be read (it is
   * tombstoned, or the thread has no flagged OP row).
   *
   * Undefined for every other item type, which already previews itself
   * through `summary`.
   */
  excerpt?: string | null;
  /**
   * `article` (PRD-107) enrichment. `kicker`, `section`, `readMinutes`,
   * `locale` and `byline` stay undefined for every other item type, and
   * `imageUrl` is also set on `gathering` items. The card needs the
   * magazine's own furniture: the kicker or section the piece runs under,
   * the byline credit, the read time and the lead art, none of which the
   * shared `title`/`summary`/`actor` triple can carry, because a magazine
   * byline is a `magazine_author` row rather than a member account.
   */
  kicker?: string;
  section?: string;
  readMinutes?: number;
  /** Set on `article` and `gathering` items. For an `article`, the piece's
   *  lead art, falling back to its social-share image (same precedence
   *  `MagazineFrontService` uses). For a `gathering`, the event's cover
   *  photo. Null when none is set. */
  imageUrl?: string | null;
  /**
   * `gathering` only: when the event happens, so the card can show the
   * event's own date and time. `startsAt` and `endsAt` are ISO instants
   * (`endsAt` is null when the host set no end); `timezone` is the IANA zone
   * the host scheduled it in, which the card formats the wall clock in. The
   * feed does not filter past events, so `startsAt` can be in the past.
   * Undefined on every other item type.
   */
  startsAt?: string;
  endsAt?: string | null;
  timezone?: string;
  /** The language of the row the card is actually showing, so a Portuguese
   *  reader served the English original can be told so. */
  locale?: string;
  byline?: MagazineByline | null;
  /**
   * `forum_thread` only (ENG-417): which mask hides the thread's author, or
   * null for a thread that shows its author. When set, `actor` is null and the
   * card renders the mask's own label with no profile link.
   */
  bylineMask?: 'anonymous' | 'official' | null;
  /** `forum_thread` only (DES-404): the thread's content warnings, so the card
   *  can cover its excerpt until the reader chooses to reveal it. */
  contentWarnings?: string[];
  /** `forum_thread` only (ENG-420): the raw category key. The frontend
   *  translates it; `summary` keeps the English text for older clients. */
  category?: string;
  /** `forum_thread` only (FEED-LIKE): the opening post's id, which the card
   *  upvotes through the same `POST /forum/posts/:id/vote` the thread page
   *  uses. Null when the OP is tombstoned, in which case the card shows no
   *  like affordance at all. */
  opPostId?: string | null;
  /**
   * Studio rich cards: the canonical root-relative path of the first Studio
   * link in a `community_post` body (`/studio/track?id=<id>`, `&t=<s>` on a
   * track), so the card can render it although `summary` is cut at 220
   * characters; `summary` then leaves that URL out. Null on every other item
   * type, on a post with no Studio link, and on a post whose body is blanked.
   */
  studioLink: string | null;
  /**
   * Cinema share links: the canonical root-relative path of the first Cinema
   * film link in a `community_post` body (`/cinema/films/<slug>`), so the
   * card can render the film although `summary` is cut at 220 characters;
   * `summary` then leaves that URL out. Null on every other item type, on a
   * post with no film link, and on a post whose body is blanked.
   */
  cinemaLink: string | null;
  /** `cinema_new_films` only: the day's films the viewer can see. */
  cinemaNewFilms?: CinemaNewFilmsFeedPayload;
}

/** The body of a `cinema_new_films` item: the Lisbon day (`YYYY-MM-DD`), how
 *  many films the viewer can see for it, and the cards of the newest ones. */
export interface CinemaNewFilmsFeedPayload {
  day: string;
  filmCount: number;
  films: CinemaTitleCard[];
}

/**
 * The magazine credit on an `article` item (PRD-107).
 *
 * Deliberately NOT folded into `actor`. `actor` is a member account: the feed
 * block-filters on it, the frontend hides items whose `actor.handle` it has
 * blocked, and its avatar links to `/members/:slug`. A magazine byline is a
 * `magazine_author` row that may belong to no member at all (plenty of
 * contributors are credited by name only), and its `slug` addresses
 * `/magazine/author/:slug`. Sending it as `actor` would put a byline slug
 * where a member handle is expected on both counts.
 *
 * `actor` is still filled in when the byline IS linked to a member
 * (`MagazineAuthor.userId`), so the card can show their profile photo and the
 * block filter has something to work with.
 */
export interface MagazineByline {
  name: string;
  /** Addresses `/magazine/author/:slug`, never a member profile. */
  slug: string;
  avatarUrl: string | null;
}

const SUMMARY_MAX = 220;

/** Contract C4: the forum card's excerpt window, matching the thread
 *  response's own excerpt (C3) so the same thread previews identically in the
 *  feed and in the forum list. */
const FORUM_EXCERPT_MAX = 180;

/** Trims a body/description down to a feed-card-sized preview. */
function truncate(text: string, max = SUMMARY_MAX): string {
  const trimmed = text.trim();
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}

/**
 * `title`/`link` for a community post: if it's scoped to a community, the
 * title names it (the community is the meaningful "context" a feed card
 * shows, mirroring the old feed mock's `context` field) and the link is the
 * post's own PERMALINK, `/community/:slug/post/:id` (SOC-02), or
 * `/book-club/:slug/post/:id` when the community is a book club
 * (`communityPostPathFor`). It used to be the community page, which dropped
 * the reader at the top of a timeline with the post they clicked somewhere
 * below.
 *
 * A flat/global post (see `CommunityPost.communityId`, nullable since Task
 * 3.2) has no community to link into, so it carries an empty title and
 * `/feed`: the permalink route is community-scoped, and a community-less post
 * has no other surface in the frontend to open.
 *
 * Studio rich cards: `studioOrigins` (from `studioShareOrigins()`) decides
 * which absolute links count as this deployment's. The first Studio link
 * becomes `studioLink` and leaves the summary.
 */
export function communityPostToFeedItem(
  post: CommunityPost,
  community: Community | null,
  author: MemberRef | null,
  studioOrigins: readonly string[],
): FeedItem {
  // The tombstone case of `toCommunityPost`, mirrored here: a deleted post
  // shows an empty body and carries no Studio link. Moderation takedowns
  // stay out of the feed through its query (`cp.deletedAt IS NULL` and
  // `excludeModerated` in `FeedService`), so this guards any later caller.
  const isBodyBlanked = post.deletedAt != null;
  const studioMatch = isBodyBlanked
    ? null
    : findStudioShareLinkMatch(post.body, studioOrigins);
  // The summary is cut from the body with its markdown-lite marks removed
  // (`markdownLitePlainText`), so a card reads as the words the post shows.
  // `studioLink` above still comes from the stored body, so a Studio link
  // written as `[text](url)` keeps its rich card.
  const plainBody = isBodyBlanked ? '' : markdownLitePlainText(post.body);
  const plainStudioMatch = isBodyBlanked
    ? null
    : findStudioShareLinkMatch(plainBody, studioOrigins);
  const bodyWithoutStudioLink = plainStudioMatch
    ? postTextWithoutStudioShareLink(plainBody, plainStudioMatch)
    : plainBody;
  // Cinema share links: read from the stored body (like `studioLink`), then
  // taken out of what is left of the summary.
  const cinemaMatch = isBodyBlanked
    ? null
    : findCinemaShareLinkMatch(post.body, studioOrigins);
  const plainCinemaMatch = isBodyBlanked
    ? null
    : findCinemaShareLinkMatch(bodyWithoutStudioLink, studioOrigins);
  const visibleBody = plainCinemaMatch
    ? postTextWithoutCinemaShareLink(bodyWithoutStudioLink, plainCinemaMatch)
    : bodyWithoutStudioLink;
  return {
    id: post.id,
    type: 'community_post',
    createdAt: post.createdAt.toISOString(),
    // A flat post has no community to name, so the title is empty and the
    // frontend supplies its own translated label.
    title: community ? community.name : '',
    summary: truncate(visibleBody),
    link: community
      ? communityPostPathFor(community.kind, community.slug, post.id)
      : '/feed',
    communityKind: community ? community.kind : null,
    actor: toAuthorSummary(author),
    studioLink: studioMatch ? studioMatch.link.path : null,
    cinemaLink: cinemaMatch ? cinemaMatch.link.path : null,
  };
}

/**
 * The "New on Cinema" card for one day's group. `cardsById` holds the cards
 * the viewer can still see; a film taken down or hidden since the grouping
 * read is left out and the count drops by the same amount. A group with no
 * visible film has no card at all (null).
 */
export function cinemaNewFilmsToFeedItem(
  group: CinemaNewFilmsGroup,
  cardsById: Map<string, CinemaTitleCard>,
): FeedItem | null {
  const films = group.titleIds.flatMap((titleId) => {
    const card = cardsById.get(titleId);
    return card ? [card] : [];
  });
  const newestFilm = films[0];
  if (!newestFilm) return null;
  const filmCount = group.filmCount - (group.titleIds.length - films.length);
  const isSingleFilm = filmCount === 1;
  return {
    id: newestFilm.id,
    type: 'cinema_new_films',
    createdAt: group.groupAt.toISOString(),
    title: isSingleFilm ? newestFilm.title : `${filmCount} new films on Cinema`,
    summary: '',
    link: isSingleFilm ? `/cinema/films/${newestFilm.slug}` : '/cinema',
    actor: null,
    studioLink: null,
    cinemaLink: null,
    cinemaNewFilms: { day: group.lisbonDay, filmCount, films },
  };
}

/**
 * What the feed knows about a thread that the thread ROW cannot tell it, read
 * off `forum_post` in one batched query per page (see
 * `FeedService.forumThreadCards`).
 *
 * Both fields exist because the denormalized `forum_thread` columns were
 * lying. `replyCount` on the row is incremented when a reply is created and
 * never decremented when one is tombstoned (ENG-132), so a thread whose three
 * replies were all deleted still advertised "3 replies" on its card. And
 * there was no preview at all (PRD-167): `summary` was `category` plus that
 * same wrong count.
 */
export interface ForumThreadCard {
  /** Contract C4: the opening post, HTML stripped and cut to 180 characters
   *  on a word boundary. Null when there is no readable OP. */
  excerpt: string | null;
  /** Live count of the thread's non-deleted replies (the OP is not a reply,
   *  matching `ForumThread.replyCount`'s own definition). */
  replyCount: number;
  /** FEED-LIKE: the opening post's id, the same one `opPostId` on `FeedItem`
   *  carries. Null when the thread has no readable OP row (every post
   *  tombstoned, OP included). */
  opPostId: string | null;
  /** FEED-LIKE: the opening post's live `vote_count`, mirrored into
   *  `FeedItem.reactionCount` on a `forum_thread` item. */
  opVoteCount: number;
  /** FEED-LIKE: whether the viewer has already upvoted the opening post,
   *  mirrored into `FeedItem.myReaction` (`'like'` or null). */
  hasViewerVoted: boolean;
}

/**
 * Contract C4 (PRD-167): the thread's opening post as a feed-card preview.
 *
 * Goes through `toPlainTextExcerpt`, the same fixed-point strip-and-collapse
 * the community moderation queue's excerpts use, so a body carrying markup
 * (or entity-encoded markup) can never reach a card as anything but text. The
 * ellipsis is appended here rather than inside the helper, which reports
 * truncation separately so each caller draws its own affordance.
 *
 * A body that strips down to nothing at all (an image-only post) is null
 * rather than an empty string, so the card renders no preview slot instead of
 * an empty one.
 */
export function toForumExcerpt(body: string | null | undefined): string | null {
  if (!body) return null;
  const { text, isTruncated } = toPlainTextExcerpt(body, FORUM_EXCERPT_MAX);
  if (!text.length) return null;
  return isTruncated ? `${text}…` : text;
}

/**
 * `summary` still names the category and the reply count, and PRD-167 adds
 * the `excerpt` beside it: the OP's own words, which is what a member
 * actually decides on. Both the count and the excerpt come from `card`, read
 * live off `forum_post` for the whole page at once, because the thread row's
 * `replyCount` counts tombstoned replies (ENG-132) and carries no body.
 *
 * `card` is optional so a caller with no `forum_post` read to hand still gets
 * a correct card: it falls back to the thread's stored count and no excerpt,
 * which is exactly the behaviour that shipped before.
 *
 * ENG-417: an official or anonymous thread gets a null `actor` and a
 * `bylineMask`, with the same precedence as `toThreadBylineAuthor` (official
 * wins over anonymous). The feed masks for every viewer, moderators included,
 * because the feed is a reading surface with no moderation role; a moderator
 * who needs the real author opens the thread in the forum, which unmasks it
 * for staff.
 *
 * FEED-LIKE: `opPostId`/`reactionCount`/`myReaction` let the card like the
 * thread the same way the thread page does (an upvote on the OP). With
 * `card`, they read the OP's live `vote_count` and the viewer's own vote off
 * `forum_post`/`forum_post_vote`. Without `card`, there is no `forum_post`
 * read to hand: `opPostId` is null (no card affordance) and `reactionCount`
 * falls back to the denormalized `ForumThread.opVoteCount` mirror so the
 * number still renders, with `myReaction` null since the viewer's own vote
 * was never read.
 */
export function forumThreadToFeedItem(
  thread: ForumThread,
  author: MemberRef | null,
  card?: ForumThreadCard,
): FeedItem {
  const replyCount = card ? card.replyCount : thread.replyCount;
  const replyWord = replyCount === 1 ? 'reply' : 'replies';
  const bylineMask: 'anonymous' | 'official' | null = thread.isOfficial
    ? 'official'
    : thread.isAnonymous
      ? 'anonymous'
      : null;
  return {
    id: thread.id,
    type: 'forum_thread',
    createdAt: thread.createdAt.toISOString(),
    title: thread.title,
    // Kept for older clients; current clients build the line from `category`.
    summary: `${thread.category} · ${replyCount} ${replyWord}`,
    link: `/thread/${thread.slug}`,
    actor: bylineMask ? null : toAuthorSummary(author),
    bylineMask,
    contentWarnings: thread.contentWarnings ?? [],
    category: thread.category,
    excerpt: card ? card.excerpt : null,
    // The feed card shows the count as context; replying still happens in the
    // thread itself, since a forum reply is a threaded post rather than a
    // one-line note.
    replyCount,
    opPostId: card ? card.opPostId : null,
    reactionCount: card ? card.opVoteCount : thread.opVoteCount,
    myReaction: card ? (card.hasViewerVoted ? 'like' : null) : null,
    studioLink: null,
    cinemaLink: null,
  };
}

export function eventToFeedItem(
  event: Event,
  host: MemberRef | null,
): FeedItem {
  return {
    id: event.id,
    type: 'gathering',
    createdAt: event.createdAt.toISOString(),
    title: event.title,
    summary: truncate(event.description),
    link: `/gatherings/${event.slug}`,
    actor: toAuthorSummary(host),
    // SEC-04: a member storage key names its uploader, so this public read
    // renders the row's opaque reference (`toImageUrlByReference`).
    imageUrl: toImageUrlByReference(
      event.coverImageUrl,
      eventCoverPhotoReference(event.id),
    ),
    startsAt: event.startAt.toISOString(),
    endsAt: event.endAt ? event.endAt.toISOString() : null,
    timezone: event.timezone,
    studioLink: null,
    cinemaLink: null,
  };
}

/**
 * A recently-joined active member, for the "People" tab. `title`/`summary`
 * are read straight off the member's own profile row (not the batched
 * `MemberRef`/`actor` lookup) since the candidate row IS the member — the
 * `actor` field is filled in for the `AuthorSummary` shape the frontend's
 * `NewMemberCard` expects (including `pronouns`, which the card renders next
 * to the name), but isn't the source of truth here. `summary` falls back from
 * `tagline` to `bio` to an empty string (both nullable). `neighbourhood`
 * (visibility-gated) and `interests` (public tags) enrich the card off the
 * profile row directly — see `FeedItem`'s field notes.
 *
 * `mutualConnectionCount` is the page's batched count for this member, or
 * undefined when it was not computed, in which case the field is omitted.
 * `sharedInterests` follows the same rule.
 */
export function newMemberToFeedItem(
  profile: Profile,
  actor: MemberRef | null,
  mutualConnectionCount?: number,
  sharedInterests?: string[],
): FeedItem {
  const actorSummary = toAuthorSummary(actor);
  return {
    id: profile.userId,
    type: 'new_member',
    createdAt: profile.createdAt.toISOString(),
    title: `${profile.firstName} ${profile.lastName}`.trim(),
    summary: profile.tagline ?? profile.bio ?? '',
    link: `/profile/${profile.slug}`,
    actor: actorSummary,
    // The framing rides only beside the avatar this item actually emits.
    photoFraming: photoFramingBeside(
      actorSummary?.avatarUrl ?? null,
      profile.photoFraming,
    ),
    // Mirrors `toMemberCard`'s gate exactly: only an `open` profile that also
    // left `hoodVisible` on exposes a neighbourhood, and it's the coarsened
    // `matchNeighbourhood(location)`, never the raw exact string. A member who
    // is `open` but hid their neighbourhood (`hoodVisible = false`) gets null
    // here, same as everywhere else.
    neighbourhood:
      profile.visibility === ProfileVisibility.Open && profile.hoodVisible
        ? matchNeighbourhood(profile.location)
        : null,
    interests: profile.tags,
    ...(mutualConnectionCount !== undefined ? { mutualConnectionCount } : {}),
    ...(sharedInterests !== undefined ? { sharedInterests } : {}),
    studioLink: null,
    cinemaLink: null,
  };
}

/**
 * A recently-joined member of a community the VIEWER also belongs to ("X
 * joined {community}"), for the `community_new_member` source
 * (`FeedService`'s `community_new_member` candidate kind — added in Task 5
 * and wired into the "communities" tab's `sourcesForTab` in Task 6). Unlike
 * `newMemberToFeedItem` (whose candidate row IS the profile), the joining
 * member's display fields come from the same
 * batched `authorId` -> `MemberRef` lookup `toFeedItems` already builds for
 * every other source, keyed by the joining user's id — `member` is `null`
 * only if that lookup came back empty (shouldn't happen: `community_members`
 * FKs to `users`, and every active user has a profile). The FINAL
 * `FeedItem.type` is deliberately `'new_member'` (not
 * `'community_new_member'`) so the frontend renders it with the same
 * `MemberCard`/`NewMemberCard` the People-tab source already uses — the
 * `'community_new_member'` string only ever exists as `FeedService`'s
 * internal candidate discriminator.
 *
 * `mutualConnectionCount` and `sharedInterests` follow `newMemberToFeedItem`'s
 * rule: carried when the page computed them, omitted when undefined. This
 * card carries no `interests` list of its own; `sharedInterests` is resolved
 * by `FeedService` from the joining member's public `tags` (fetched in one
 * batched lookup per page, since a `MemberRef` holds no tags).
 *
 * `photoFraming` is the joining member's stored framing, fetched by
 * `FeedService` in one batched lookup per page (a `MemberRef` holds no
 * framing). It is emitted only beside the emitted `actor.avatarUrl`, so a
 * hidden photo or an inactive-member stand-in carries null.
 */
export function communityNewMemberToFeedItem(
  membershipId: string,
  joinedAt: Date,
  member: MemberRef | null,
  community: Community | null,
  mutualConnectionCount?: number,
  sharedInterests?: string[],
  photoFraming?: MemberPhotoFraming | null,
): FeedItem {
  const actorSummary = toAuthorSummary(member);
  return {
    id: membershipId,
    type: 'new_member',
    createdAt: joinedAt.toISOString(),
    // PRD-507. The anonymous stand-in reads like a missing member: no name
    // in the title and no profile to link to.
    title:
      member && !member.isInactiveMember
        ? `${member.firstName} ${member.lastName}`.trim()
        : 'A member',
    summary: community ? `Joined ${community.name}` : 'Joined a community',
    link:
      member && !member.isInactiveMember ? `/profile/${member.slug}` : '/feed',
    actor: actorSummary,
    photoFraming: photoFramingBeside(
      actorSummary?.avatarUrl ?? null,
      photoFraming,
    ),
    ...(mutualConnectionCount !== undefined ? { mutualConnectionCount } : {}),
    ...(sharedInterests !== undefined ? { sharedInterests } : {}),
    studioLink: null,
    cinemaLink: null,
  };
}

/** The comparison key for one interest tag: trimmed and lower-cased, so
 *  "Ceramics " and "ceramics" count as the same interest. */
export function interestKey(tag: string): string {
  return tag.trim().toLowerCase();
}

/**
 * The member's interests that the viewer also lists, for `sharedInterests`.
 * Walks `memberTags` in the member's own order and returns each match in the
 * member's original spelling. A tag that is blank once trimmed never
 * matches, and a second tag with the same key as an earlier one is skipped,
 * so the card never shows one interest twice.
 */
export function interestsInCommon(
  memberTags: readonly string[] | null | undefined,
  viewerInterestKeys: ReadonlySet<string>,
): string[] {
  if (!memberTags?.length || !viewerInterestKeys.size) return [];
  const seenKeys = new Set<string>();
  const shared: string[] = [];
  for (const tag of memberTags) {
    const key = interestKey(tag);
    if (!key || seenKeys.has(key) || !viewerInterestKeys.has(key)) continue;
    seenKeys.add(key);
    shared.push(tag);
  }
  return shared;
}

/**
 * A published magazine piece (PRD-107).
 *
 * TWO article rows, on purpose. `canonical` is the piece as the archive knows
 * it: the row with `translation_of_article_id IS NULL`, and the row whose
 * `(published_at, id)` the whole feed merge orders and paginates on.
 * `displayed` is the row whose WORDS the card shows: the reader-language
 * translation when the desk has published one, and `canonical` itself
 * otherwise. Splitting them is what stops one piece appearing twice on the
 * home screen while still letting a Portuguese reader read it in Portuguese
 * (see `FeedService`'s `magazine_article` candidate case).
 *
 * `createdAt` is the canonical piece's PUBLISH instant, not its `created_at`:
 * a piece drafted in March and published today belongs at the top of today's
 * feed, and `published_at` is what every public magazine read already orders
 * by. It is also why the substitution never moves a row: a translation
 * shipped a week later would otherwise jump the piece back to the top.
 *
 * `link` addresses the DISPLAYED row's slug, so a translated card opens the
 * translation, which is a first-class article at its own address.
 */
export function magazineArticleToFeedItem(
  canonical: { id: string; publishedAt: Date | null },
  displayed: {
    slug: string;
    title: string;
    dek: string;
    kicker: string;
    section: string;
    readMinutes: number;
    heroImageKey: string;
    socialImage: string;
    locale: string;
  },
  byline: MagazineByline | null,
  actor: MemberRef | null,
): FeedItem {
  return {
    id: canonical.id,
    type: 'article',
    // Non-null by construction: the candidate query admits only rows with
    // `published_at IS NOT NULL AND published_at <= now`.
    createdAt: (canonical.publishedAt ?? new Date()).toISOString(),
    title: displayed.title,
    summary: truncate(displayed.dek),
    // `routeMap.ts#article` is `/magazine/article`, read by `?id=<slug>`.
    link: `/magazine/article?id=${encodeURIComponent(displayed.slug)}`,
    actor: toAuthorSummary(actor),
    kicker: displayed.kicker,
    section: displayed.section,
    readMinutes: displayed.readMinutes,
    // Lead art first, share image only as a fallback: they are two separate
    // editorial decisions and the art on the page is the one this card shows.
    // Mirrors `MagazineFrontService`'s precedence exactly.
    imageUrl:
      toImageUrl(displayed.heroImageKey) ?? toImageUrl(displayed.socialImage),
    locale: displayed.locale,
    byline,
    studioLink: null,
    cinemaLink: null,
  };
}
