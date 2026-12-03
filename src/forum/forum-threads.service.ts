import {
  POST_AUTHOR_FILTER_COLUMN_SQL,
  THREAD_AUTHOR_FILTER_COLUMN_SQL,
} from './forum-author-filter';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { isUniqueViolation } from '../common/db-errors';
import { truncateCharacters } from '../common/text-characters';
import {
  DataSource,
  EntityManager,
  In,
  IsNull,
  Not,
  Repository,
  SelectQueryBuilder,
} from 'typeorm';
import { CurrentUserData } from '../auth/decorators/current-user.decorator';
import { FORUM_THREAD_CREATED, ForumThreadCreatedEvent } from './forum.events';
import {
  CursorKeyset,
  CursorPage,
  cursorPaginate,
} from '../common/cursor-pagination';
import { escapeLikeTerm } from '../common/like-escape';
import {
  FORUM_POST_SEARCH_COLUMNS,
  FORUM_THREAD_SEARCH_COLUMNS,
  FORUM_THREAD_SEARCH_FIELDS,
  foldedHaystack,
  foldedSearchQuery,
  foldedSearchTerm,
  searchRankExpression,
  weightedSearchVector,
} from '../search/search-text';
import { MemberLookup, MemberRef } from '../common/member-ref';
import { allocateUniqueSlug, slugify } from '../common/slug.util';
import { MentionNotificationService } from '../mentions/mention-notification.service';
import { CommunityMembershipService } from '../communities/community-membership.service';
import { isGatedTier } from '../communities/community-gate';
import {
  COMMUNITY_MODERATION_SUBJECT_TYPE,
  assertCommunityInteriorReadable,
} from '../communities/community-read-gate';
import {
  ownRosterRowCountsSql,
  parentStaffOfSpaceSql,
} from '../communities/subcommunity-rules';
import {
  ContentModerationService,
  ContentModerationState,
} from '../content-moderation/content-moderation.service';
import { ModAuditService } from '../moderation/mod-audit.service';
import { NotificationType } from '../notifications/entities/notification.entity';
import { NotificationsService } from '../notifications/notifications.service';
import {
  AccessTier,
  Community,
} from '../communities/entities/community.entity';
import { TopicPostLinkService } from '../content/topic-post-link.service';
import { BlockFilterService } from '../social/block-filter.service';
import { Profile } from '../users/entities/profile.entity';
import { UserRole } from '../users/entities/user.entity';
import { ForumSubscriptionsService } from './forum-subscriptions.service';
import { CreateThreadPollDto } from './dto/create-thread-poll.dto';
import { CreateThreadFundingDto } from './dto/create-thread-funding.dto';
import {
  forumCommunityOpenToEveryoneSql,
  forumThreadCommunityOpenSql,
  forumThreadNotHeldByArchiveSql,
  isThreadHeldByArchive,
} from './forum-community-closure';
import { ForumPostPhotoDto } from './dto/forum-post-photo.dto';
import { ForumPostEdit } from './entities/forum-post-edit.entity';
import { ForumPostPhoto } from './entities/forum-post-photo.entity';
import { ForumPostVote } from './entities/forum-post-vote.entity';
import { ForumPost } from './entities/forum-post.entity';
import { ForumThread } from './entities/forum-thread.entity';
import { ForumThreadFunding } from './entities/forum-thread-funding.entity';
import {
  ASK_AUTO_END_MS,
  AskEndedReason,
  CALL_CLOSING_WINDOW_MS,
  FUNDING_CATEGORY,
  FundingListFilter,
  OPEN_CALL_TAG,
  ResolvedFundingFields,
  fundingException,
  isFundingCategory,
  isFundingKind,
  normalizeFundingLink,
  withServerOwnedFundingTag,
} from './forum-funding';
import {
  OPEN_CALL_STATE_SQL,
  countFundingFacets,
  openCallStateParameters,
  type ForumFundingFacets,
} from './forum-funding-facets';
import {
  ForumFundingReviewFacts,
  ForumFundingService,
} from './forum-funding.service';
import {
  ResolvedPollInput,
  insertThreadPoll,
  pollViewsByThread,
  resolvePollLabels,
} from './forum-poll';
import {
  PostPhotoInput,
  assertPublicPostPhotoKeys,
  assertSinglePhotoSpelling,
  insertPostPhotos,
  normalizePostPhotos,
  photoRowsByPost,
} from './forum-post-photo';
import {
  ForumPollView,
  ForumThreadResponse,
  ForumThreadViewer,
  UNREAD_REPLY_COUNT_CAP,
  toForumThreadResponse,
} from './forum-response';
import {
  decodeTopThreadsCursor,
  encodeTopThreadsCursor,
} from './forum-top-keyset';

/**
 * Reason code on the 403 a write gets in a thread whose community was
 * archived. An archive leaves the community readable to its roster and shuts
 * its write side for everyone, its own staff and platform moderators
 * included. The archive refuses:
 *
 * - a reply and a poll vote (SEC-166, `assertCanReplyInThread`);
 * - a post vote (`ForumPostsService.assertCanVote`) and a post body edit
 *   (`ForumPostsService.updatePostBody`) (ENG-751);
 * - a thread edit (title, tags, category, funding details), marking or
 *   clearing the accepted answer, and following the thread (ENG-751);
 * - restoring a deleted post (`ForumPostsService.restorePost`) (ENG-759);
 * - deleting a reply (`ForumPostsService.tombstonePost`) and withdrawing a
 *   whole thread (`ForumThreadsService.deleteThread`) (ENG-761), as the
 *   community board refuses a post delete. The one delete it keeps open is
 *   the author cancelling a held scheduled thread (ENG-765, exits below);
 * - approving a thread held for review (`reviewThread` approve) (ENG-764):
 *   it would publish a new thread into the frozen record and send its
 *   announcements. Rejecting stays open, because it keeps the thread out
 *   of sight;
 * - locking or unlocking (`setLocked`), pinning (`setPinned` to true) and
 *   setting or clearing the official byline (`setOfficial`) (ENG-764), for
 *   platform moderators and admins too: each changes the lock badge, the
 *   pinned bucket or the displayed author the roster reads;
 * - the author retracting a co-author credit (`removeCoAuthor` called by
 *   the author) (ENG-764), which changes the byline.
 *
 * A thread scheduled for later is held while the archive lasts (ENG-765,
 * decision 8): one that had not announced itself and whose `publishedAt`
 * falls after the archive (`isThreadHeldByArchive`) stays unpublished. It is
 * hidden wherever a scheduled thread is hidden (`assertVisibleOr404`, the
 * browse gate, `forumThreadLiveSql`), to everyone but its author and the
 * staff paths that reach a scheduled thread, and `publishLoadedThread` sends
 * none of its announcements (profile activity, topic link, co-author credit
 * notice, @mentions), so an approved fundraiser held this way opens no ask.
 * After an unarchive it goes live by the normal path and announces once. A
 * thread that went live before the archive stays frozen as it stands.
 *
 * A platform takedown of harmful content stays open: report actions write
 * `content_moderation` rows through `ContentModerationService.applyAction`
 * and never call either delete.
 *
 * Five exits stay open, each with its reason:
 *
 * - unfollowing (`setSubscribed` false), so a member can still stop the
 *   notifications of a thread they follow;
 * - the author cancelling a held scheduled thread (`deleteThread` called by
 *   the author on a thread `isThreadHeldByArchive` holds) (ENG-765), because
 *   nobody else has read it and the archive is what keeps it waiting.
 *   Moderators and co-authors stay refused, and a live thread's delete stays
 *   refused for its author too (ENG-761);
 * - a co-author removing their own name (`removeCoAuthor` called by the
 *   co-author), because the author wrote the credit and the co-author never
 *   chose to carry it;
 * - the author ending their fundraiser (`endFundingAsk`), so an archived
 *   community stops asking for money once the goal is met or the ask closes;
 * - a moderator unpinning (`setPinned` false), so an archived thread hands
 *   its pin slot back to the live forum.
 *
 * System paths never reach these checks: the block listener
 * (`ForumCoAuthorBlockListener`) clears a credit with its own update, and
 * account erasure writes raw SQL, so both keep working in an archive.
 */
export const FORUM_COMMUNITY_ARCHIVED_CODE = 'FORUM_COMMUNITY_ARCHIVED';

export function forumCommunityArchivedException(): ForbiddenException {
  return new ForbiddenException({
    statusCode: 403,
    message: 'This community has been archived',
    code: FORUM_COMMUNITY_ARCHIVED_CODE,
  });
}

/**
 * ENG-751: the archive half of the write gate, for the writes that already
 * passed their own visibility gate (`loadOr404`, `loadByIdOr404`, or the
 * author check on a post edit). A thread in no community passes. A thread
 * whose community row is gone answers the read gate's 404, failing closed as
 * `assertCanReplyInThread` does (ENG-745). An archived community answers
 * `forumCommunityArchivedException()`.
 */
export async function assertThreadCommunityNotArchived(
  manager: EntityManager,
  communityId: string | null | undefined,
): Promise<void> {
  if (!communityId) return;
  const community = await manager.findOne(Community, {
    where: { id: communityId },
    select: { id: true, archivedAt: true },
  });
  if (!community) {
    throw new NotFoundException('Thread not found');
  }
  if (community.archivedAt != null) {
    throw forumCommunityArchivedException();
  }
}

/**
 * The options every thread visibility gate takes. Shared by `loadOr404` (by
 * slug) and `loadByIdOr404` (by id) so the two entry points cannot drift.
 */
export interface ThreadVisibilityOptions {
  bypassCommunityAccess?: boolean;
  includeDeleted?: boolean;
  /**
   * Skip the scheduled/under-review gate (`isThreadPublished`), for the staff
   * and admin entry points that must reach a thread no member can see yet: the
   * moderator detail read, lock/pin/official/delete, and the post list behind
   * them. The thread's own AUTHOR needs no flag — `assertVisibleOr404` lets
   * them past the gate on their own rows.
   */
  includeUnpublished?: boolean;
}

const DEFAULT_LIMIT = 20;
const MAX_SLUG_ATTEMPTS = 5;
const MAX_TAGS = 5;
// Cap on simultaneously pinned threads — mirrors
// `ConversationsService.MAX_PINNED_CONVERSATIONS`, enforced the same way (an
// application-code count check in `setPinned`, not a DB constraint).
const MAX_PINNED_THREADS = 3;

// Content warnings a thread may carry. Matches `CreateThreadDto`'s
// `@ArrayMaxSize(8)`; repeated here because this is what actually trims the
// stored array, the way `MAX_TAGS` does for `tags`.
const MAX_CONTENT_WARNINGS = 8;

// The categories where an anonymous byline is allowed at all (server-enforced;
// see `CreateThreadDto.isAnonymous`). These are the ones where anonymity is the
// difference between asking and not asking: a health question, a housing ask,
// a trans-specific thread, a legal worry, a relationship question, and a
// funding question (an associação or NIF problem, a rejected application).
//
// The frontend composer offers exactly this list (`ANONYMOUS_CATEGORIES` in
// `compose/composeCategories.data.ts`). Keep the two identical: a checkbox the
// server ignores publishes the post under the author's own name.
//
// Everywhere else `isAnonymous` coerces to false, because an anonymous byline
// on a general thread costs the forum accountability and buys the author
// nothing they needed.
const ANONYMOUS_CATEGORIES: readonly string[] = [
  'health',
  'housing',
  'trans',
  'legal',
  'relationships',
  'funding',
];

// How far ahead `publishAt`/`closesAt` may be set. A deadline or an embargo
// further out than a year is not a schedule, and the ceiling is what stops a
// mistyped year from parking a thread in the next century where nobody will
// ever see it fire.
const MAX_SCHEDULE_AHEAD_MS = 365 * 24 * 60 * 60 * 1000;

// `forum_thread.review_state` values. NULL (never submitted) is the fourth
// state and deliberately has no constant: it is the ABSENCE of a review, not a
// value, and every read path spells it `IS NULL`.
const REVIEW_STATE_PENDING = 'pending';
const REVIEW_STATE_APPROVED = 'approved';
// A thread a reviewer turned down. It fails the read gate exactly as `pending`
// does, so the thread stays reachable by its author and by staff and by nobody
// else; nothing is deleted, which is what makes a rejection reversible by a
// human rather than by a restore.
const REVIEW_STATE_REJECTED = 'rejected';

/**
 * THE member-facing thread read gate, as ONE verbatim SQL string.
 *
 * Two facts hide a thread from everybody but its author and the moderators: it
 * is scheduled for later (`published_at` in the future), or it is waiting on an
 * editorial/council review that has not approved it (`review_state` is
 * 'pending' or 'rejected'). NULL `review_state` means NEVER SUBMITTED, which is
 * the state of nearly every thread on the forum and is VISIBLE — see
 * `ForumThread.reviewState`.
 *
 * WHY THIS IS A CONSTANT AND WHY ITS TEXT IS FROZEN.
 * `AddForumRichComposer1817300000000` rebuilt both hot keyset indexes
 * (`IDX_forum_thread_visible_top_keyset`,
 * `IDX_forum_thread_visible_unanswered_created_at_id`) as PARTIAL indexes whose
 * predicates contain `(review_state IS NULL OR review_state = 'approved')`
 * written exactly that way. Postgres proves an OR predicate by matching each
 * query arm against a predicate arm, so a logically equivalent rewrite —
 * `review_state IS DISTINCT FROM 'pending'`, `COALESCE(review_state,
 * 'approved') = 'approved'`, the arms reordered, or the arms split across two
 * `andWhere` calls — does NOT match, and the `top` and `unanswered` sorts
 * silently lose their seek. One exported constant, emitted through one
 * `andWhere`, is what stops the two spellings from drifting apart across five
 * call sites.
 *
 * `published_at <= now()` rides in the SAME string but is NOT in either index
 * predicate, and cannot be: index predicates must be IMMUTABLE and `now()` is
 * STABLE, so Postgres rejects it outright. It stays a filter on the rows the
 * seek already returned, which is cheap for the right reason — the rows it
 * removes are the scheduled-future tail, clustered at the newest end of both
 * sorts. It leads the string rather than trailing it only because it is the
 * cheaper test; the disjunction behind it is untouched either way.
 */
export const FORUM_THREAD_VISIBLE_SQL = forumThreadVisibleSql('t');

/**
 * The same gate for a query builder running under a DIFFERENT alias.
 *
 * The frozen text above is frozen in its ARMS and their ORDER, which is what
 * the planner's predicate prover matches on; the alias qualifying each column
 * is not part of that and cannot be, since it is whatever the caller named
 * their builder. So this is one template emitting one spelling, and
 * `FORUM_THREAD_VISIBLE_SQL` is that template applied to the forum's own `t` —
 * which is deliberately NOT the same thing as running the finished string
 * through a rewrite (read the docstring above for why one must never do that).
 *
 * `SavedAvailabilityService.resolveThreads` is why this exists. That service
 * re-applies every forum read predicate by hand for bookmarked threads (its own
 * comment says "predicate for predicate") and had already fallen behind this
 * gate, so a bookmarked thread that was scheduled or waiting on a review could
 * still surface a title on a saved list. It now calls this instead of writing a
 * third spelling that can fall behind again.
 */
export function forumThreadVisibleSql(alias: string): string {
  return `${alias}.published_at <= now() AND (${alias}.review_state IS NULL OR ${alias}.review_state = 'approved')`;
}

/**
 * ENG-765: the forum's read gate with the archive hold added, for the readers
 * that hide a scheduled thread: `forumThreadVisibleSql(alias)` AND
 * `forumThreadNotHeldByArchiveSql(alias)`. A thread its community's archive
 * holds (`isThreadHeldByArchive`) fails it exactly as a scheduled thread
 * does, so the same author and staff bypasses apply around it.
 *
 * The frozen string leads unchanged and the hold rides as one more conjunct,
 * so the review arms still match the partial index predicates. Use it inside
 * an OR arm or under NOT as one unit (`(${forumThreadLiveSql(a)} OR ...)`);
 * the forum's own browse gate emits the two halves as two `andWhere` calls
 * (`applyPublishedThreadGate`).
 */
export function forumThreadLiveSql(alias: string): string {
  return `${forumThreadVisibleSql(alias)} AND ${forumThreadNotHeldByArchiveSql(alias)}`;
}

/**
 * Funding & Grants: true while no moderator has hidden or removed the
 * thread's opening post (a `content_moderation` row under either forum
 * subject type with `hidden_at` or `removed_at` set). A takedown of the OP
 * takes its donate or application link down with it, so the funding views
 * (`open`, `closing`, `asks`), the duplicate-link lookup and the saved-call
 * reminders (`fundingSaverVisibleSql`) all leave such a thread out.
 *
 * Returns a bare `NOT EXISTS (...)` (no leading AND) over the caller's
 * already-quoted thread alias, for example `'"t"'`. It takes no bind
 * parameters, and its inner aliases (`"op"`, `"moderation"`) are scoped to
 * the subquery.
 */
export function forumOpNotTakenDownSql(threadAlias: string): string {
  return `NOT EXISTS (
           SELECT 1
             FROM "forum_post" "op"
             JOIN "content_moderation" "moderation"
               ON "moderation"."subject_id" = "op"."id"::text
              AND "moderation"."subject_type" IN ('post', 'reply')
            WHERE "op"."thread_id" = ${threadAlias}."id"
              AND "op"."is_op" = true
              AND ("moderation"."hidden_at" IS NOT NULL OR "moderation"."removed_at" IS NOT NULL)
         )`;
}

/**
 * The single-row twin of `FORUM_THREAD_VISIBLE_SQL`, for the by-slug/by-id
 * reads that hold a loaded thread rather than a query builder
 * (`assertVisibleOr404`).
 *
 * Kept as a hand-written mirror rather than generated from the SQL on purpose:
 * the SQL's text is frozen for the planner's sake (see above), and running it
 * through any transformation to produce this is exactly the kind of cleverness
 * that would eventually rewrite the frozen string. The two are short, they sit
 * next to each other, and a spec pins them together.
 */
export function isThreadPublished(
  // A `Pick`, not a whole `ForumThread`, for one caller: `create` has to know
  // whether the thread it is about to insert will be visible BEFORE the row
  // exists, so it can decide between fanning out inline and deferring. Asking
  // the same function rather than restating the two conditions there is what
  // keeps the predicate single.
  thread: Pick<ForumThread, 'publishedAt' | 'reviewState'>,
): boolean {
  const reviewState = thread.reviewState ?? null;
  return (
    thread.publishedAt.getTime() <= Date.now() &&
    (reviewState === null || reviewState === REVIEW_STATE_APPROVED)
  );
}

// How far back `top` looks (PRD-161). `top` with no time window at all means
// "top ever", and on any forum older than a few months that is a fixed monument
// nobody's new thread can join: the same handful of all-time favourites, in the
// same order, every visit. Thirty days makes the tab answer "what is the forum
// rallying around lately", which is the question the reader actually has.
const TOP_WINDOW_DAYS = 30;

// Below this many threads inside the window, `top` drops the window and ranks
// the whole forum instead. A brand-new (or simply quiet) forum would otherwise
// meet its readers with three threads under a tab that promises the best of the
// place. One page's worth is the threshold: fewer than that and the window is
// hiding more than it is focusing.
const TOP_WINDOW_MIN_THREADS = 20;

// How long a thread's author may re-file their own thread (C8/PRD-163).
// Mis-filing is a mistake people notice immediately, and a day is long enough
// to notice it. Past that the thread has been read, replied to and linked from
// its category, so moving it is a janitorial act with consequences for other
// people, and a moderator (who can move it at any time) is the right one to do
// it.
const CATEGORY_MOVE_WINDOW_MS = 24 * 60 * 60 * 1000;

// `content_moderation.subject_type` values a forum post can be filed under —
// the same pair `ForumPostsService.SUBJECT_TYPES` holds (a forum post is
// reportable as either `post` or `reply` depending on the report form it came
// through, both keyed by the post's uuid). Replicated here rather than imported
// because that constant is `private static` on the sibling service, exactly as
// `MODERATOR_ROLES` below is replicated. Keep the two in sync: this one exists
// only so a hidden or removed OP's words stay out of a thread card's `excerpt`.
const OP_MODERATION_SUBJECT_TYPES: readonly string[] = ['post', 'reply'];

// What a thread card assumes about an OP nobody has moderated.
const OP_NOT_MODERATED: ContentModerationState = {
  hidden: false,
  removed: false,
};

// `mod_audit_logs.action` values for the staff thread actions (BE-COM-19).
// Free-form `varchar` on the entity, matching the existing platform actions
// (`suspension_lifted`, `role_changed`, …); the audit feed's `action` filter
// takes the exact string, so these are the contract the admin UI filters on.
const THREAD_AUDIT_ACTIONS = {
  locked: 'thread_locked',
  unlocked: 'thread_unlocked',
  pinned: 'thread_pinned',
  unpinned: 'thread_unpinned',
  officialSet: 'thread_official_set',
  officialCleared: 'thread_official_cleared',
  deleted: 'thread_deleted',
  // The moderator review verdict. Audited like every other staff action on a
  // thread, and more than most of them need to be: an approval is what puts a
  // thread in front of the whole forum, and a rejection is what keeps it from
  // ever getting there, so both are decisions an appeal has to be able to find.
  reviewApproved: 'thread_review_approved',
  reviewRejected: 'thread_review_rejected',
} as const;

// A `GET /forum/threads` sort mode (mirrors `ListThreadsQuery.sort`). `new` and
// `unanswered` page the `(createdAt, id)` keyset; `active` swaps the leading
// keyset column (see `keysetForSort`); `top` has its own three-column keyset
// and recency window (see `paginateTop`).
//
// Omitting `sort` means `active`, NOT `new`: an unparameterised call is a
// reader arriving at the forum with no opinion, and "where is the conversation
// right now" serves them better than either "what was posted most recently"
// (which buries a thread the moment anything newer exists, however dead) or the
// old frontend default of `top` (see `paginateTop`). The frontend default
// matches.
export type ThreadSort = 'new' | 'top' | 'active' | 'unanswered';

// Per-category visible-thread counts plus an `all` total — the
// `GET /forum/threads/counts` shape (`{ all } & Record<category, number>`).
export type ThreadCategoryCounts = Record<string, number>;

// The moderator predicate `ForumPostsService` uses (a `CurrentUserData.role`,
// derived from the JWT, of `moderator` or `admin`). Replicated here rather than
// imported — it isn't exported from that sibling service — so lock/unlock gate
// on exactly the same roles. Keep the two in sync.
const MODERATOR_ROLES: readonly string[] = [UserRole.Moderator, UserRole.Admin];
// Exported so `ForumController` threads the exact same moderator predicate into
// the read paths (`list`/`getBySlug`/`create`) that need the viewer's role to
// compute the OP card's moderation/lock flags — one source of truth.
export function isModeratorRole(role: string): boolean {
  return MODERATOR_ROLES.includes(role);
}

// Normalizes author-supplied tags for storage: trim, lowercase, strip a leading
// `#`, drop empties, dedupe (first-wins), cap at `MAX_TAGS`. Applied on create +
// update so `forum_thread.tags` is always clean and matches the same shape the
// `:tag = ANY(t.tags)` filter normalizes a query tag to (`normalizeTag`).
// `excludedTag` (optional) is dropped before the cap counts it.
function normalizeTags(
  tags: string[] | undefined,
  excludedTag?: string,
): string[] {
  if (!tags) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    const tag = raw.trim().toLowerCase().replace(/^#+/, '').trim();
    if (!tag || seen.has(tag) || tag === excludedTag) continue;
    seen.add(tag);
    out.push(tag);
    if (out.length >= MAX_TAGS) break;
  }
  return out;
}

// Funding & Grants: the tag set a thread of `kind` stores. The server-owned
// `open-call` tag is dropped from the member's input BEFORE the `MAX_TAGS` cap,
// so a member who also sent it keeps all five of their own tags on an
// ordinary thread; `withServerOwnedFundingTag` then puts it first on a call.
function storedThreadTags(
  kind: string | null,
  tags: string[] | undefined,
): string[] {
  return withServerOwnedFundingTag(
    kind,
    normalizeTags(tags, OPEN_CALL_TAG),
    MAX_TAGS,
  );
}

// Whether two stored tag sets are the same tags in the same order. Order
// counts because it is what the card renders.
function haveSameTagsInOrder(
  previous: readonly string[],
  next: readonly string[],
): boolean {
  return (
    previous.length === next.length &&
    previous.every((tag, index) => tag === next[index])
  );
}

// Normalizes author-supplied content warnings for storage: trim, drop empties,
// dedupe (first-wins, case-insensitively), cap at `MAX_CONTENT_WARNINGS`.
//
// Deliberately NOT lowercased the way `normalizeTags` lowercases tags. A tag is
// a filter KEY and has to match `:tag = ANY(t.tags)` exactly, so its case has to
// be flattened; a content warning is a LABEL a reader reads, nothing queries
// across them, and flattening "HRT" to "hrt" would only make it harder to read.
// Deduping still ignores case, so a composer sending both spellings stores one.
function normalizeContentWarnings(warnings: string[] | undefined): string[] {
  if (!warnings) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of warnings) {
    const warning = raw.trim();
    const key = warning.toLowerCase();
    if (!warning || seen.has(key)) continue;
    seen.add(key);
    out.push(warning);
    if (out.length >= MAX_CONTENT_WARNINGS) break;
  }
  return out;
}

// Normalizes a single filter tag to the same shape `normalizeTags` stores, so
// `?tag=%23Housing` matches a persisted `housing`.
function normalizeTag(tag: string): string {
  return tag.trim().toLowerCase().replace(/^#+/, '').trim();
}

// The `open`, `closing` and `asks` funding views answer one page of at most
// this many rows with no cursor (Funding & Grants plan, delta 7).
const FUNDING_VIEW_MAX_ROWS = 100;

/** `GET /forum/funding/lookup`'s 200 body. */
export interface FundingLookupResult {
  slug: string;
  title: string;
  deadline: string | null;
}

export interface CreateThreadInput {
  title: string;
  body: string;
  category: string;
  tags?: string[];
  communitySlug?: string;
  isOfficial?: boolean;
  /** Storage key of one optional photo on the opening post (SOC-13). */
  image?: string;
  /** 'question' | 'guide' | 'proposal' | 'share' | 'call' | 'ask'; omitted = unclassified. */
  kind?: string;
  /** Author-chosen warnings, normalized by `normalizeContentWarnings`. */
  contentWarnings?: string[];
  /**
   * Requested anonymity. NOT what gets stored: `create` coerces it to false
   * outside `ANONYMOUS_CATEGORIES` and whenever `isOfficial` wins.
   */
  isAnonymous?: boolean;
  /** A second member to credit, by handle. Resolved to a user id in `create`. */
  coAuthorHandle?: string;
  /** Free-text neighbourhood the thread is about. */
  neighbourhood?: string;
  /** 'pt' | 'en' | 'both'; omitted = unstated. */
  language?: string;
  /** Requested cross-post. Coerced to false without a `communitySlug`. */
  crossPosted?: boolean;
  /** ISO-8601; when the thread stops taking replies. Window checked in `create`. */
  closesAt?: string;
  /** ISO-8601; a scheduled publish. Maps to `publishedAt`, `now()` when absent. */
  publishAt?: string;
  /** Create the thread with `reviewState: 'pending'` instead of publishing it. */
  submitForReview?: boolean;
  /** An optional poll, 2-6 options. Validated by `resolvePollLabels` in `create`. */
  poll?: CreateThreadPollDto;
  /** Up to four photos on the opening post, in the author's order. */
  photos?: ForumPostPhotoDto[];
  /**
   * The structured half of an open call or a fundraiser. Validated by
   * `ForumFundingService.resolveForCreate` before the insert transaction.
   */
  funding?: CreateThreadFundingDto;
}

/**
 * The half of a new thread that `create` has already resolved, coerced or
 * rejected before the insert transaction opens.
 *
 * Separate from `CreateThreadInput` because these are not what the CALLER sent:
 * `isAnonymous` here is the flag after the category and `isOfficial` rules ran,
 * `coAuthorId` is a resolved user id rather than the handle that was posted, and
 * the two dates have been parsed and window-checked. Keeping them in their own
 * shape is what stops `createWithUniqueSlug` from having to remember which
 * fields of `input` it may trust.
 */
interface ResolvedThreadFields {
  isOfficial: boolean;
  isAnonymous: boolean;
  crossPosted: boolean;
  coAuthorId: string | null;
  publishedAt: Date;
  reviewState: string | null;
  closesAt: Date | null;
  /**
   * The create fan-out mark the row is INSERTED with: `now()` for a thread that
   * is visible the moment it commits (the insert is its own claim — no other
   * request can be racing for a row that does not exist yet), `null` for a
   * scheduled or pending-review thread, whose fan-out is owed and will be
   * claimed later by `publishThread`. See `ForumThread.fannedOutAt`.
   */
  fannedOutAt: Date | null;
  /**
   * The validated funding row to insert with the thread, or null for a thread
   * that is neither an open call nor a fundraiser.
   */
  funding: ResolvedFundingFields | null;
}

/** The community a thread in the staff review queue was written in. */
export interface ForumReviewQueueCommunity {
  slug: string;
  name: string;
}

/**
 * One row of `GET /admin/forum/review`: the ordinary thread response (read
 * with the moderator view) plus the thread's community, or null for a thread
 * that belongs to no community.
 */
export interface ForumReviewQueueRow extends ForumThreadResponse {
  community: ForumReviewQueueCommunity | null;
  /**
   * Funding & Grants: where a fundraiser's money would go, how verified its
   * poster is and how old their account is. Null on every other kind.
   */
  fundingReview: ForumFundingReviewFacts | null;
}

export { THREAD_AUTHOR_FILTER_COLUMN_SQL } from './forum-author-filter';

@Injectable()
export class ForumThreadsService {
  private readonly logger = new Logger(ForumThreadsService.name);

  constructor(
    @InjectRepository(ForumThread)
    private readonly threads: Repository<ForumThread>,
    @InjectRepository(ForumPost)
    private readonly posts: Repository<ForumPost>,
    @InjectRepository(ForumPostVote)
    private readonly votes: Repository<ForumPostVote>,
    @InjectRepository(Profile)
    private readonly profiles: Repository<Profile>,
    @InjectRepository(ForumPostEdit)
    private readonly edits: Repository<ForumPostEdit>,
    private readonly dataSource: DataSource,
    private readonly blockFilter: BlockFilterService,
    private readonly mentions: MentionNotificationService,
    private readonly eventEmitter: EventEmitter2,
    private readonly membership: CommunityMembershipService,
    // DISC-5 — reconciles a newly created thread's tags against the topics
    // directory (`ContentModule`, imported by `ForumModule`).
    private readonly topicPostLink: TopicPostLinkService,
    // BE-COM-19 — lock/pin/official are staff actions that mutate a thread
    // every member can see; they append a `mod_audit_logs` row so `GET
    // /mod/audit` and its CSV export (the governance audit trail) are not
    // silently missing them. Exported by `ModerationModule`, imported by
    // `ForumModule`.
    private readonly modAudit: ModAuditService,
    // SOC-13 — thread following. Owned by this module, so a plain constructor
    // injection: it exists to be shared between `ForumThreadsService` (auto
    // -subscribe the author on create, resolve `isSubscribed` on every read)
    // and `ForumPostsService` (auto-subscribe the replier, fan the reply out).
    private readonly subscriptions: ForumSubscriptionsService,
    // PRD-167 — the thread card now carries an `excerpt` of the opening post,
    // so the read paths have to know whether a moderator hid or removed that
    // OP before they quote it. One batched lookup per page (see
    // `resolveOpModeration`). Exported by `ContentModerationModule`, already
    // imported by `ForumModule` for `ForumPostsService`'s own read policy.
    private readonly contentModeration: ContentModerationService,
    // The author's own word on a review verdict. `NotificationsModule` does not
    // import `ForumModule`, so this is a plain import with no `forwardRef` —
    // same shape as every other module that reaches it.
    private readonly notifications: NotificationsService,
    // Funding & Grants: the side table behind open calls and fundraisers.
    // Owned by this module and depending on nothing in it, so a plain
    // injection with no `forwardRef`.
    private readonly funding: ForumFundingService,
  ) {}

  // GET /forum/threads?category=&cursor=&sort=&tag=&q= — a cursor page ordered
  // by `sort` (default `active`), narrowed by category/tag/text.
  async list(
    viewerId: string,
    category: string | undefined,
    cursor: string | undefined,
    limit: number | undefined,
    sort?: ThreadSort,
    tag?: string,
    q?: string,
    viewerIsModerator = false,
    fundingFilter?: FundingListFilter,
  ): Promise<CursorPage<ForumThreadResponse>> {
    const qb = this.threads.createQueryBuilder('t');
    // Threads by a member blocked either way, or one the viewer has muted,
    // never enter the page (spec §2). Applied to the query rather than to the
    // fetched rows so `cursorPaginate`'s `LIMIT` counts only visible threads —
    // post-query filtering (`FeedService.dropBlocked`) returns short pages.
    // `t`'s author column is `author_id` under `SnakeNamingStrategy`.
    this.blockFilter.excludeHidden(
      qb,
      viewerId,
      THREAD_AUTHOR_FILTER_COLUMN_SQL,
    );
    // A gated community's threads never enter a non-member's browse list (H1).
    // Every tier but `public` is gated, and this is the same gate `loadOr404`
    // and the feed apply, so the list cannot leak a thread the detail read
    // would 404.
    this.applyCommunityAccessFilter(qb, viewerId);
    // A withdrawn thread leaves the browse list for everyone but staff
    // (PRD-160), before any of the narrowing below, so the same set every other
    // read path admits is the set the page is drawn from.
    this.excludeDeletedThreads(qb, viewerIsModerator);
    // A thread scheduled for later, or waiting on a review, is not part of what
    // the forum is showing yet. Folded on HERE, before the sort branches, so
    // both keyset paths inherit it: `cursorPaginate`'s seek and `paginateTop`'s
    // (including the window-size count it runs on a clone of this builder).
    this.applyPublishedThreadGate(qb, viewerIsModerator);
    if (category) {
      qb.andWhere('t.category = :category', { category });
    }
    // Funding & Grants: `fundingView` narrows the funding category only.
    const fundingView =
      category && isFundingCategory(category) ? fundingFilter?.view : undefined;
    const isFundingStateView =
      fundingView === 'open' ||
      fundingView === 'closing' ||
      fundingView === 'asks';
    // On every ordinary page, pinned threads live in their own bucket
    // (`listPinned`, rendered above this paginated list) and are excluded here
    // so a pinned thread never appears twice across a scroll session. The
    // funding state views are the one exception: they list every matching
    // call or ask, pinned ones included, because the funding page draws no
    // pinned bucket above them.
    if (!isFundingStateView) {
      qb.andWhere('t.is_pinned = false');
    }
    // `q`/`tag` fold in AFTER the block filter (spec §Backend): same visibility
    // rules first, then narrow the visible set by text (title or any visible
    // reply body, C9) / tag membership.
    this.applyTextAndTagFilters(qb, q, tag);
    // `unanswered` is not a distinct sort column — it's the default
    // `(createdAt, id)` keyset narrowed to UNRESOLVED threads, so it keeps
    // `keysetForSort` returning undefined below.
    //
    // It used to narrow on `reply_count = 0`, which made the label a lie: a
    // question with forty replies and no resolution counted as answered, and
    // the one sort that could have surfaced the forum's open questions instead
    // surfaced only the ones nobody had spoken in yet. It now means what it
    // says — no accepted answer — backed by the partial keyset index
    // `IDX_forum_thread_unanswered_created_at_id`, which covers exactly the
    // rows this branch can return (SOC-13).
    if (sort === 'unanswered') {
      qb.andWhere('t.accepted_post_id IS NULL');
    }
    // Funding discussion: the funding category's threads with no call or ask
    // behind them, on the ordinary cursor.
    if (fundingView === 'discussion') {
      qb.andWhere(
        'NOT EXISTS (SELECT 1 FROM "forum_thread_funding" "funding_absent" WHERE "funding_absent"."thread_id" = "t"."id")',
      );
    }
    if (isFundingStateView) {
      return this.pageFundingView(
        qb,
        fundingView,
        fundingFilter ?? {},
        viewerId,
        viewerIsModerator,
      );
    }

    // `top` needs three sort columns and a recency window, neither of which the
    // shared `CursorKeyset` models, so it pages through its own seek (see
    // `paginateTop`). Every other sort goes through `cursorPaginate`.
    const page =
      sort === 'top'
        ? await this.paginateTop(qb, cursor, limit ?? DEFAULT_LIMIT)
        : // `keyset` swaps the leading sort column for `active` (and for an
          // omitted sort, which means `active`); for `new`/`unanswered` it's
          // undefined, so `cursorPaginate` uses its default `(createdAt, id)`
          // keyset with the `true` millisecond-precision flag.
          // `ForumThread.createdAt` is migrated to `timestamptz(3)` (see
          // `1785001400000-NarrowCursorCreatedAtPrecision.ts`), so that default
          // path uses `IDX_forum_thread_created_at_id` instead of a full scan +
          // in-memory sort; the `active` keyset is backed by its own DESC
          // composite index (`AddForumOpDenormalization`, narrowed to the
          // undeleted rows by `AddForumThreadSoftDelete`).
          await cursorPaginate(
            qb,
            cursor,
            limit ?? DEFAULT_LIMIT,
            't',
            true,
            this.keysetForSort(sort),
          );

    return {
      data: await this.toThreadResponses(
        page.rows,
        viewerId,
        viewerIsModerator,
      ),
      pageInfo: { nextCursor: page.nextCursor, hasMore: page.hasMore },
    };
  }

  /**
   * The `top` sort's own keyset page (PRD-161).
   *
   * TWO THINGS ARE WRONG WITH A NAIVE `top`, and this fixes both.
   *
   * First, the ORDER. `op_vote_count DESC, id DESC` has no meaningful second
   * sort key, so every thread on zero votes comes back in uuid order. On a
   * young forum that is nearly every thread, which made the forum's landing
   * page a shuffled list that did not change as people posted, and buried a
   * thread from a minute ago under anything that had ever collected one upvote.
   * `last_activity_at` goes in the middle, so the zero-vote tail (and every
   * other tie) falls back to recency.
   *
   * Second, the WINDOW. With no time bound at all, `top` means "top ever" and
   * the tab becomes a monument: the same all-time favourites, in the same
   * order, that no new thread can ever join. Narrowing to threads created in
   * the last `TOP_WINDOW_DAYS` makes it mean "top recently", which is the
   * question a reader opening that tab is asking.
   *
   * The window is dropped entirely when fewer than `TOP_WINDOW_MIN_THREADS`
   * threads fall inside it, because a quiet month must not meet readers with a
   * near-empty page under a tab promising the best of the forum. That decision
   * is made once, on the first page, and then RIDES IN THE CURSOR
   * (`encodeTopThreadsCursor`) so every later page of the same scroll answers
   * the same question. Re-deciding per page would let a thread created
   * underneath the reader flip the window mid-scroll and drop or repeat whole
   * blocks of threads.
   *
   * Like the other mutable-key sorts, a vote or a reply can still move a thread
   * across a page boundary mid-scroll; see `keysetForSort` for why that is
   * accepted here.
   */
  private async paginateTop(
    qb: SelectQueryBuilder<ForumThread>,
    cursor: string | undefined,
    limit: number,
  ): Promise<{
    rows: ForumThread[];
    nextCursor: string | null;
    hasMore: boolean;
  }> {
    const decoded = cursor ? decodeTopThreadsCursor(cursor) : null;
    const windowStart = new Date(
      Date.now() - TOP_WINDOW_DAYS * 24 * 60 * 60 * 1000,
    );
    // First page decides; later pages inherit. The count runs against a CLONE
    // carrying every filter already folded onto `qb` (blocks, community access,
    // deleted, category, q/tag), so it counts exactly the threads this page
    // could return, never the whole table.
    const isWindowed = decoded
      ? decoded.isWindowed
      : (await qb
          .clone()
          .andWhere('t.created_at >= :topWindowStart', {
            topWindowStart: windowStart,
          })
          .getCount()) >= TOP_WINDOW_MIN_THREADS;
    if (isWindowed) {
      qb.andWhere('t.created_at >= :topWindowStart', {
        topWindowStart: windowStart,
      });
    }

    // Raw column expressions, matching `cursorPaginate`'s alternate-keyset
    // path: TypeORM re-parses a dotted ORDER BY term as `alias.column`, so the
    // quoted form is what keeps these verbatim. All three descend, which is
    // what lets `IDX_forum_thread_top_keyset` serve the whole ordering.
    qb.orderBy('"t"."op_vote_count"', 'DESC')
      .addOrderBy('"t"."last_activity_at"', 'DESC')
      .addOrderBy('t.id', 'DESC');

    if (decoded) {
      // Row-constructor comparison, so the three columns are compared as one
      // tuple and a page boundary can never fall between two threads the cursor
      // cannot separate. `<` because every column descends.
      qb.andWhere(
        `("t"."op_vote_count", "t"."last_activity_at", "t"."id") < (:topVoteCount, :topLastActivityAt, :topId)`,
        {
          topVoteCount: decoded.opVoteCount,
          topLastActivityAt: decoded.lastActivityAt,
          topId: decoded.id,
        },
      );
    }

    // `limit + 1` to detect a further page without a second count query, the
    // extra row trimmed before returning — same shape as `cursorPaginate`.
    const rows = await qb.take(limit + 1).getMany();
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const lastRow = page[page.length - 1];

    return {
      rows: page,
      nextCursor:
        hasMore && lastRow ? encodeTopThreadsCursor(lastRow, isWindowed) : null,
      hasMore,
    };
  }

  // GET /forum/threads/counts?q=&tag= — per-category visible-thread counts plus
  // an `all` total, honoring the same block filter + q/tag narrowing as
  // `list()`. One `GROUP BY category` query, never a per-category round-trip.
  async counts(
    viewerId: string,
    q: string | undefined,
    tag: string | undefined,
    viewerIsModerator = false,
  ): Promise<ThreadCategoryCounts> {
    const qb = this.threads
      .createQueryBuilder('t')
      .select('t.category', 'category')
      .addSelect('COUNT(*)', 'count')
      .groupBy('t.category');
    this.blockFilter.excludeHidden(
      qb,
      viewerId,
      THREAD_AUTHOR_FILTER_COLUMN_SQL,
    );
    // Same gated-community gate as `list` (H1) so the category badges never
    // count threads the viewer can't open.
    this.applyCommunityAccessFilter(qb, viewerId);
    // Same soft-delete gate as `list` (PRD-160): a badge that counts a
    // withdrawn thread promises a row the list will not draw, and the count is
    // itself a leak — "this category has one more thread than you can see".
    this.excludeDeletedThreads(qb, viewerIsModerator);
    // And the same scheduled/under-review gate, for exactly that reason: a
    // badge counting a thread nobody can open is both a broken promise and a
    // leak ("something is pending in health").
    this.applyPublishedThreadGate(qb, viewerIsModerator);
    this.applyTextAndTagFilters(qb, q, tag);

    const rows = await qb.getRawMany<{ category: string; count: string }>();
    // Accumulate per-category counts and the running `all` total in one pass.
    // `COUNT(*)` comes back as a string (pg bigint). `{ all }` is spread last so
    // an empty result still returns `{ all: 0 }`.
    const perCategory: Record<string, number> = {};
    let all = 0;
    for (const row of rows) {
      const count = Number(row.count);
      perCategory[row.category] = count;
      all += count;
    }
    return { ...perCategory, all };
  }

  // `fundingFacets` for GET /forum/threads?category=funding (first page only,
  // see `ForumController.listThreads`): how many threads each Funding &
  // Grants chip would list. The base is `list()`'s, gate for gate and in the
  // same order, up to its view branch; the view, eligibility and scope rows
  // are then counted with their own filter lifted (`countFundingFacets`).
  async fundingFacets(
    viewerId: string,
    q: string | undefined,
    tag: string | undefined,
    sort: ThreadSort | undefined,
    viewerIsModerator: boolean,
    fundingFilter: FundingListFilter,
  ): Promise<ForumFundingFacets> {
    const qb = this.threads.createQueryBuilder('t');
    this.blockFilter.excludeHidden(
      qb,
      viewerId,
      THREAD_AUTHOR_FILTER_COLUMN_SQL,
    );
    this.applyCommunityAccessFilter(qb, viewerId);
    this.excludeDeletedThreads(qb, viewerIsModerator);
    this.applyPublishedThreadGate(qb, viewerIsModerator);
    qb.andWhere('t.category = :category', { category: FUNDING_CATEGORY });
    this.applyTextAndTagFilters(qb, q, tag);
    if (sort === 'unanswered') {
      qb.andWhere('t.accepted_post_id IS NULL');
    }
    // LEFT, so a thread with no call or ask behind it (a discussion) stays in
    // the scan; `thread_id` is the side table's primary key, so no fan-out.
    qb.leftJoin(
      ForumThreadFunding,
      'funding',
      '"funding"."thread_id" = "t"."id"',
    );
    return countFundingFacets(
      qb,
      fundingFilter,
      {
        opNotTakenDownSql: forumOpNotTakenDownSql('"t"'),
        approvedReviewState: REVIEW_STATE_APPROVED,
      },
      new Date(),
    );
  }

  /**
   * Appends one `mod_audit_logs` row for a staff thread action (BE-COM-19).
   *
   * These actions carry no report and no target member, so the audit feed's
   * `subjectFor()` would render them as the generic "Platform action". The
   * thread's title and slug therefore go into `note`, which is both the
   * column the feed shows as the reason and the one its `q` free-text filter
   * searches — so a moderator can find "who locked this thread" by pasting
   * the slug.
   *
   * Best-effort: the thread mutation this documents has already committed, so
   * a failed audit write is logged and swallowed rather than turned into a
   * 500 for an action that actually succeeded (same posture as
   * `RoadmapAdminService.audit`). It is deliberately the caller's
   * responsibility to only call this on a real state transition.
   */
  private async auditThreadAction(
    user: CurrentUserData,
    action: string,
    thread: ForumThread,
    reason?: string,
  ): Promise<void> {
    const note = reason
      ? `Thread "${thread.title}" (${thread.slug}) — ${reason}`
      : `Thread "${thread.title}" (${thread.slug})`;
    try {
      await this.modAudit.writeAuditLog(
        null,
        user.userId,
        action,
        undefined,
        note,
      );
    } catch (error) {
      this.logger.warn(
        `Failed to write the ${action} audit row for forum thread ${thread.slug}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  // POST /forum/threads/:slug/lock|unlock — moderator-only lock toggle. The
  // role gate isn't resource-scoped, so a non-moderator gets 403 up front,
  // before the slug is even resolved. Idempotent: re-locking a locked thread is
  // a no-op write-wise but still echoes the current state. `reason` is only
  // ever applied on the locking transition (`unlock` never passes one) and is
  // cleared back to null on unlock — see `ForumThread.lockReason`'s docstring.
  async setLocked(
    slug: string,
    user: CurrentUserData,
    locked: boolean,
    reason?: string,
  ): Promise<ForumThreadResponse> {
    if (!isModeratorRole(user.role)) {
      throw new ForbiddenException('Only a moderator can lock threads');
    }
    // The role gate above proved a platform moderator — let them act on a
    // thread in any community, including a Private one they aren't a member of
    // (the community access gate is for non-member READS, not moderation).
    const thread = await this.loadOr404(slug, user.userId, {
      bypassCommunityAccess: true,
      // A withdrawn thread stays reachable to staff, so a lock applied as part
      // of handling a report does not depend on the author not having deleted
      // it first (PRD-160).
      includeDeleted: true,
      // Same posture for a scheduled or under-review thread: a moderator who
      // has to lock one before it lands must be able to reach it.
      includeUnpublished: true,
    });
    // An archive freezes the lock state too (ENG-764): locking and unlocking
    // both change what the roster reads, so an archived community refuses
    // either with `FORUM_COMMUNITY_ARCHIVED_CODE`, platform moderators
    // included. Checked after the role gate, before anything is written.
    await assertThreadCommunityNotArchived(
      this.threads.manager,
      thread.communityId,
    );
    if (thread.isLocked !== locked) {
      thread.isLocked = locked;
      const trimmedReason = reason?.trim();
      thread.lockReason = locked && trimmedReason ? trimmedReason : null;
      await this.threads.save(thread);
      // Only on an actual transition: re-locking an already-locked thread is
      // a no-op write, and a no-op does not belong in an audit trail.
      await this.auditThreadAction(
        user,
        locked ? THREAD_AUDIT_ACTIONS.locked : THREAD_AUDIT_ACTIONS.unlocked,
        thread,
        locked && trimmedReason ? trimmedReason : undefined,
      );
    }
    const [byline, op] = await Promise.all([
      this.bylineRefs(thread, user.userId),
      this.resolveOp(thread.id, user.userId, isModeratorRole(user.role)),
    ]);
    // The role gate above already proved the caller is a moderator.
    return toForumThreadResponse(
      thread,
      byline.author,
      { userId: user.userId, isModerator: isModeratorRole(user.role) },
      op.opPost,
      op.myVote,
      // These staff echoes have never resolved the caller's own subscription
      // (a moderator locking a thread is rarely following it); passed
      // explicitly now only because `opModeration` sits behind it.
      false,
      op.moderation,
      // Same for the unread badge: nothing here resolves a watermark, and null
      // is "no unread information", never "nothing new".
      null,
      byline.coAuthor,
      op.opPhotos,
      op.poll,
      op.fundingRow,
      await this.communityArchiveStampOf(thread),
    );
  }

  // POST /forum/threads/:slug/pin|unpin — moderator-only pin toggle, same
  // shape as `setLocked`. Pinning past `MAX_PINNED_THREADS` 409s rather than
  // silently displacing an older pin — the caller unpins one first.
  // `pinnedAt` is the ordering watermark (`listPinned` sorts by it): set to
  // `now()` on pin, cleared to `null` on unpin so a re-pin gets a fresh
  // timestamp rather than reusing a stale one.
  async setPinned(
    slug: string,
    user: CurrentUserData,
    pinned: boolean,
  ): Promise<ForumThreadResponse> {
    if (!isModeratorRole(user.role)) {
      throw new ForbiddenException('Only a moderator can pin threads');
    }
    // See `setLocked`: a platform moderator may pin a thread regardless of the
    // community's access tier.
    const thread = await this.loadOr404(slug, user.userId, {
      bypassCommunityAccess: true,
      // See `setLocked`: staff reach a withdrawn thread (PRD-160). Unpinning
      // one is the realistic case here.
      includeDeleted: true,
      // And a scheduled one, so a thread can be pinned ahead of its own
      // publish instant rather than only after it lands.
      includeUnpublished: true,
    });
    // An archive refuses a new pin (ENG-764). Unpinning is an exit and stays
    // open, so an archived thread can hand its pin slot back to the live
    // forum.
    if (pinned) {
      await assertThreadCommunityNotArchived(
        this.threads.manager,
        thread.communityId,
      );
    }
    if (thread.isPinned !== pinned) {
      if (pinned) {
        // Withdrawn threads do not hold a pin slot: they are not in anybody's
        // sticky bucket, so counting one would silently cost the forum a pin
        // nobody can see or release (PRD-160).
        const pinnedCount = await this.threads.count({
          where: { isPinned: true, deletedAt: IsNull() },
        });
        if (pinnedCount >= MAX_PINNED_THREADS) {
          throw new ConflictException(
            `Only ${MAX_PINNED_THREADS} threads can be pinned at once`,
          );
        }
      }
      thread.isPinned = pinned;
      thread.pinnedAt = pinned ? new Date() : null;
      await this.threads.save(thread);
      await this.auditThreadAction(
        user,
        pinned ? THREAD_AUDIT_ACTIONS.pinned : THREAD_AUDIT_ACTIONS.unpinned,
        thread,
      );
    }
    const [byline, op] = await Promise.all([
      this.bylineRefs(thread, user.userId),
      this.resolveOp(thread.id, user.userId, isModeratorRole(user.role)),
    ]);
    // The role gate above already proved the caller is a moderator.
    return toForumThreadResponse(
      thread,
      byline.author,
      { userId: user.userId, isModerator: isModeratorRole(user.role) },
      op.opPost,
      op.myVote,
      // These staff echoes have never resolved the caller's own subscription
      // (a moderator locking a thread is rarely following it); passed
      // explicitly now only because `opModeration` sits behind it.
      false,
      op.moderation,
      // Same for the unread badge: nothing here resolves a watermark, and null
      // is "no unread information", never "nothing new".
      null,
      byline.coAuthor,
      op.opPhotos,
      op.poll,
      op.fundingRow,
      await this.communityArchiveStampOf(thread),
    );
  }

  // PATCH /admin/forum/threads/:slug/official — admin-only toggle, flipping a
  // published thread's displayed author between the real poster and
  // "QueerPulse Official" (see `isOfficial` on the entity). Reachable only
  // through `AdminForumController`, which gates the whole controller on the
  // admin role via `RolesGuard`/`@Roles(UserRole.Admin)` — unlike
  // `setLocked`/`setPinned`, there's no in-method role check here.
  async setOfficial(
    slug: string,
    user: CurrentUserData,
    official: boolean,
  ): Promise<ForumThreadResponse> {
    const thread = await this.loadOr404(slug, undefined, {
      // Admin-only route; a withdrawn thread stays reachable (PRD-160), and so
      // does a scheduled or under-review one.
      includeDeleted: true,
      includeUnpublished: true,
    });
    // An archive freezes the displayed author (ENG-764): setting and clearing
    // the official byline are both refused in an archived community, for
    // admins too. Checked before anything is written.
    await assertThreadCommunityNotArchived(
      this.threads.manager,
      thread.communityId,
    );
    // A fundraiser is posted under its author's own name (donors need to know
    // who they are trusting), so the official byline is refused on an ask.
    // Clearing it stays allowed, which repairs any row that carries it.
    if (official && thread.kind === 'ask') {
      throw fundingException(
        'funding_ask_not_anonymous',
        "A fundraiser keeps its author's own name, so it cannot carry the official byline",
      );
    }
    if (thread.isOfficial !== official) {
      thread.isOfficial = official;
      await this.threads.save(thread);
      await this.auditThreadAction(
        user,
        official
          ? THREAD_AUDIT_ACTIONS.officialSet
          : THREAD_AUDIT_ACTIONS.officialCleared,
        thread,
      );
    }
    const [byline, op] = await Promise.all([
      this.bylineRefs(thread, user.userId),
      this.resolveOp(thread.id, user.userId, isModeratorRole(user.role)),
    ]);
    return toForumThreadResponse(
      thread,
      byline.author,
      { userId: user.userId, isModerator: isModeratorRole(user.role) },
      op.opPost,
      op.myVote,
      // These staff echoes have never resolved the caller's own subscription
      // (a moderator locking a thread is rarely following it); passed
      // explicitly now only because `opModeration` sits behind it.
      false,
      op.moderation,
      // Same for the unread badge: nothing here resolves a watermark, and null
      // is "no unread information", never "nothing new".
      null,
      byline.coAuthor,
      op.opPhotos,
      op.poll,
      op.fundingRow,
      await this.communityArchiveStampOf(thread),
    );
  }

  // GET /forum/threads/pinned?category= — the small, unpaginated "sticky"
  // bucket rendered above the regular list (see `list()`, which excludes
  // pinned threads from its own page so nothing appears twice). Most-recently-
  // pinned first; capped at `MAX_PINNED_THREADS` (already enforced on write by
  // `setPinned`, so this cap is a defensive ceiling, not expected to bite).
  async listPinned(
    viewerId: string,
    category: string | undefined,
    viewerIsModerator: boolean,
  ): Promise<ForumThreadResponse[]> {
    const qb = this.threads
      .createQueryBuilder('t')
      .andWhere('t.is_pinned = true');
    this.blockFilter.excludeHidden(
      qb,
      viewerId,
      THREAD_AUTHOR_FILTER_COLUMN_SQL,
    );
    // Same gated-community gate as `list` (H1): a pinned thread in a gated
    // community stays out of a non-member's sticky bucket.
    this.applyCommunityAccessFilter(qb, viewerId);
    // Same soft-delete gate as `list` (PRD-160). A pinned thread that is later
    // withdrawn would otherwise be the loudest row on the page.
    this.excludeDeletedThreads(qb, viewerIsModerator);
    // Same scheduled/under-review gate, and the sticky bucket is where it
    // matters most: a pinned thread is the loudest row on the page, so one
    // published a week early is the most visible mistake the composer can make.
    this.applyPublishedThreadGate(qb, viewerIsModerator);
    if (category) {
      qb.andWhere('t.category = :category', { category });
    }
    const rows = await qb
      .orderBy('t.pinned_at', 'DESC')
      .addOrderBy('t.id', 'DESC')
      .take(MAX_PINNED_THREADS)
      .getMany();
    return this.toThreadResponses(rows, viewerId, viewerIsModerator);
  }

  // Cross-entity global search (SearchService). Ranked and accent-insensitive
  // since SOC-08: a full-text branch over the accent-folded title supplies
  // relevance, and the old substring branch is kept OR'd alongside it so
  // "trans" still finds "transfeminine" (full text matches whole tokens, so
  // replacing the substring test outright would have been a regression).
  // Reply bodies live in `ForumPostsService.searchByText`, a separate result
  // type. Reuses the same block filter and gated-community gate as `list()`.
  async searchByText(
    viewerId: string,
    term: string,
    limit: number,
    offset = 0,
  ): Promise<ForumThreadResponse[]> {
    const pattern = `%${escapeLikeTerm(term)}%`;
    const searchVector = weightedSearchVector('t', FORUM_THREAD_SEARCH_FIELDS);
    const searchHaystack = foldedHaystack('t', FORUM_THREAD_SEARCH_COLUMNS);
    const searchTsQuery = foldedSearchQuery('searchTerm');
    const foldedTerm = foldedSearchTerm('searchTerm');
    const foldedPattern = foldedSearchTerm('searchPattern');
    const qb = this.threads
      .createQueryBuilder('t')
      .where(
        `(${searchVector} @@ ${searchTsQuery} OR ${searchHaystack} LIKE ${foldedPattern})`,
        { searchTerm: term, searchPattern: pattern },
      );
    this.blockFilter.excludeHidden(
      qb,
      viewerId,
      THREAD_AUTHOR_FILTER_COLUMN_SQL,
    );
    // Same gated-community gate as `list` (H1): global search must not
    // surface a gated community's thread titles to a non-member, on any tier
    // but `public`.
    this.applyCommunityAccessFilter(qb, viewerId);
    // Withdrawn threads leave global search too (PRD-160), unconditionally: the
    // caller (`SearchService`) carries only the viewer's id and this path
    // already treats every viewer as a non-moderator (see the `false` passed to
    // `toThreadResponses` below), so there is no staff view to preserve here.
    this.excludeDeletedThreads(qb, false);
    // Same for scheduled and under-review threads, and unconditionally for the
    // same reason: this caller carries only a viewer id and already treats every
    // viewer as a non-moderator. A search box that returns the TITLE of a
    // pending guide has published it.
    this.applyPublishedThreadGate(qb, false);
    // Relevance first, recency as the tiebreaker. Selected under a DOT-FREE
    // alias and ordered by that alias for the same reason
    // `ProfilesService.searchMembers` does it: TypeORM re-parses every ORDER BY
    // term as `alias.column`, and a raw expression full of dots would be
    // mistaken for one.
    const rows = await qb
      .addSelect(
        searchRankExpression(
          searchVector,
          searchTsQuery,
          searchHaystack,
          foldedTerm,
        ),
        'search_rank',
      )
      .orderBy('search_rank', 'DESC')
      .addOrderBy('t.last_activity_at', 'DESC')
      // `.limit()`/`.offset()` rather than `.take()`/`.skip()`: this query
      // orders by a selected expression alias, and `.take()`'s DISTINCT-id
      // rewrite cannot carry one.
      .limit(limit)
      .offset(offset)
      .getMany();
    // Search cards don't surface OP moderation actions; the caller
    // (`SearchService`) has only the viewer id, so treat as non-moderator.
    return this.toThreadResponses(rows, viewerId, false);
  }

  // GET /forum/threads/:slug
  async getBySlug(
    slug: string,
    viewerId: string,
    viewerIsModerator = false,
  ): Promise<ForumThreadResponse> {
    // A non-member reading a gated community's thread by slug 404s (H1), on
    // every tier but `public`; a platform moderator bypasses so they can still
    // open a reported thread.
    const thread = await this.loadOr404(slug, viewerId, {
      bypassCommunityAccess: viewerIsModerator,
      // Direct navigation to a withdrawn thread 404s for everybody but staff
      // (PRD-160), who keep the detail view so a report against it stays
      // reviewable.
      includeDeleted: viewerIsModerator,
      // Likewise a scheduled or under-review thread. Note there is no author
      // flag to pass: `assertVisibleOr404` already lets a member past this gate
      // on their OWN rows, so an author can open the thread they scheduled.
      includeUnpublished: viewerIsModerator,
    });
    const [byline, op, isSubscribed, unreadByThread] = await Promise.all([
      this.bylineRefs(thread, viewerId),
      this.resolveOp(thread.id, viewerId, viewerIsModerator),
      this.subscriptions.isSubscribed(thread.id, viewerId),
      // Read BEFORE the member's own `POST /threads/:slug/read` lands, which is
      // the point: this is the count of what arrived while they were away, and
      // the thread page uses it to mark where they left off.
      this.unreadReplyCountsByThread([thread.id], viewerId),
    ]);
    return toForumThreadResponse(
      thread,
      byline.author,
      { userId: viewerId, isModerator: viewerIsModerator },
      op.opPost,
      op.myVote,
      isSubscribed,
      op.moderation,
      unreadByThread.get(thread.id) ?? null,
      byline.coAuthor,
      op.opPhotos,
      op.poll,
      op.fundingRow,
      await this.communityArchiveStampOf(thread),
    );
  }

  /**
   * POST /forum/threads/:slug/read — stamp the viewer's read watermark
   * (C7/PRD-170).
   *
   * The forum had no unread marker of any kind. A member following five threads
   * got notifications, but the list gave them nothing: no watermark, no
   * per-thread badge, no highlight of what had arrived since. Catching up meant
   * reopening each thread and scrolling for something they might well have read
   * already.
   *
   * READING IS NOT FOLLOWING. `markRead` creates the row with
   * `is_following = false` and never touches that flag again, so opening a
   * thread stamps where the member got to and signs them up for nothing. The
   * two facts live on one row precisely so they can be written independently
   * (see `ForumThreadSubscription`).
   *
   * Goes through `loadOr404` with the caller's id, so a watermark can only be
   * stamped on a thread the member could actually read: a gated community's
   * thread, a blocked author's thread and a withdrawn thread all 404 here
   * exactly as they do everywhere else.
   *
   * Returns `{ ok: true }` rather than the thread. It fires on every thread
   * open, the client already holds the thread it just rendered, and the only
   * field the stamp changes is the one the client is about to clear anyway.
   *
   * `upTo` (PRD-409) is the timestamp of the newest reply the member actually
   * had on screen. Stamping "now" marked a reply that arrived while the page
   * was open as read before anybody saw it. A value in the future is clamped
   * to now, so a skewed client clock cannot push the watermark past replies
   * that have yet to be written. Omitted, it means now, as it always did.
   */
  async markRead(
    slug: string,
    user: CurrentUserData,
    upTo?: string,
  ): Promise<{ ok: true }> {
    // A moderator never meets the scheduled/under-review gate, here or anywhere
    // else: they can open the thread, so stamping where they got to must not
    // 404. The author passes on their own rows without a flag.
    const thread = await this.loadOr404(slug, user.userId, {
      includeUnpublished: isModeratorRole(user.role),
    });
    // `@IsISO8601()` admits a few shapes `Date.parse` cannot read (an ISO week
    // date, say). Those fall back to now, the same as an omitted `upTo`, so an
    // Invalid Date never reaches the watermark write.
    const requestedReadAt = upTo ? Date.parse(upTo) : Number.NaN;
    const readAt = Number.isNaN(requestedReadAt)
      ? new Date()
      : new Date(Math.min(requestedReadAt, Date.now()));
    await this.subscriptions.markRead(thread.id, user.userId, readAt);
    return { ok: true };
  }

  // POST /forum/threads — creates the thread row *and* its OP post (the
  // oldest `ForumPost` for the thread) atomically, with a unique slug
  // allocated from `title` (mirrors `EventsService.saveWithUniqueSlug` /
  // `CommunitiesService.createWithUniqueRef`'s retry-on-23505 loop).
  async create(
    authorId: string,
    input: CreateThreadInput,
    viewerIsModerator = false,
    viewerIsAdmin = false,
  ): Promise<ForumThreadResponse> {
    // Resolve the optional community BEFORE the create transaction opens —
    // a non-member gets 403 (or a missing/archived community 404s) without a
    // thread ever being inserted. Mirrors `EventsService.create`.
    let communityId: string | null = null;
    if (input.communitySlug) {
      communityId = await this.membership.assertMemberBySlug(
        input.communitySlug,
        authorId,
      );
      // `assertMemberBySlug` above already 403s a non-member, so only a
      // member reaches this check: a community a moderator took down 404s
      // for a member who is not its staff.
      await this.assertCommunityNotTakenDown(
        { id: communityId, slug: input.communitySlug },
        authorId,
      );
    }
    // Only an admin can actually post as "QueerPulse Official" — silently
    // coerced here (not a 403) since the composer only shows the checkbox to
    // admins in the first place; anyone else's value is simply ignored.
    // A fundraiser never carries the official byline either: donors need the
    // name of the member behind the link, so the flag is coerced off for an
    // ask the same quiet way.
    const isOfficial =
      viewerIsAdmin && !!input.isOfficial && input.kind !== 'ask';
    // Anonymity is coerced the same way, against two rules. It is allowed only
    // in the categories where it is the difference between asking and not
    // asking, and `isOfficial` wins outright when both arrive: the platform
    // speaking under its own name and a member hiding theirs are opposite acts,
    // so a row claiming both is resolved HERE rather than left for the mapper
    // (which resolves it again anyway, since an admin can flip `isOfficial` on
    // afterwards and the database has no constraint to appeal to).
    const isAnonymous =
      !isOfficial &&
      !!input.isAnonymous &&
      ANONYMOUS_CATEGORIES.includes(input.category.trim().toLowerCase());
    // Cross-posting means "this community's thread ALSO shows in the town
    // square", so it says nothing about a thread that belongs to no community —
    // that thread is already there. Coerced off rather than 400'd, matching
    // `isOfficial`: it is a checkbox only the community composer shows.
    const crossPosted = communityId != null && !!input.crossPosted;
    // Funding & Grants: an open call carries a `funding` object and lives in
    // the funding category; every other kind carries none. Resolved here with
    // everything else that can REJECT the request, so a malformed call costs
    // no insert.
    const resolvedFunding = this.funding.resolveForCreate({
      kind: input.kind,
      category: input.category,
      title: input.title,
      body: input.body,
      isAnonymous: !!input.isAnonymous,
      funding: input.funding,
    });
    // A fundraiser needs a phone-verified author: checked before any insert.
    // The gate is the author's own (they are the one posting here); edits
    // are never phone-gated (see `ForumFundingService.assertCanPostAsk`).
    const isAsk = resolvedFunding?.kind === 'ask';
    if (isAsk) {
      await this.funding.assertCanPostAsk(authorId);
    }
    // The three that can REJECT the request, resolved before the transaction
    // opens so a bad handle or a date in the past costs no insert. Mirrors the
    // community resolution above.
    const coAuthorId = await this.resolveCoAuthorId(
      input.coAuthorHandle,
      authorId,
      { communityId, crossPosted },
    );
    // No `publishAt` means publish now. The column has no database default on
    // purpose (a `DEFAULT now()` would silently publish a scheduled thread the
    // moment an insert forgot the column), so this is the one place that
    // decides it.
    const publishedAt =
      this.parseScheduledInstant(input.publishAt, 'publishAt') ?? new Date();
    // ENG-423: the one-year cap on `closesAt` runs from the moment the thread
    // opens. Measured from now, a thread scheduled eleven months ahead could
    // only stay open for one month.
    const closesAt = this.parseScheduledInstant(
      input.closesAt,
      'closesAt',
      publishedAt,
    );
    this.assertClosesAfterPublish(publishedAt, closesAt);
    // The opening post's photos and the thread's poll, resolved here with
    // everything else that can REJECT the request, so a blank option label, a
    // duplicated option or a poll closing before its thread is even published
    // costs no insert. Same posture as the community, the co-author handle and
    // the two dates above.
    assertSinglePhotoSpelling(input.image, input.photos);
    const photos = normalizePostPhotos(input.photos);
    // The opening post stores nothing yet, so a photo the forum photo
    // reference could not serve is refused with the rest.
    assertPublicPostPhotoKeys(input.image, photos, []);
    const resolvedPoll = this.resolvePoll(input.poll, publishedAt);
    const resolved: ResolvedThreadFields = {
      isOfficial,
      isAnonymous,
      crossPosted,
      coAuthorId,
      publishedAt,
      closesAt,
      // A thread sent to the editors or the council starts PENDING, which
      // keeps it out of every member-facing read until somebody approves it.
      // Everything else starts NULL: never submitted, and visible.
      // A fundraiser is always read by a moderator first, whatever the
      // composer sent: for an ask the platform makes the author's choice.
      reviewState: input.submitForReview || isAsk ? REVIEW_STATE_PENDING : null,
      // Filled in immediately below, once the two fields it reads are set.
      fannedOutAt: null,
      funding: resolvedFunding,
    };
    // THE ONE QUESTION THAT DECIDES WHETHER THE FAN-OUT HAPPENS NOW.
    //
    // A thread published straight away (the overwhelmingly common case) keeps
    // exactly the behaviour it has always had: the activity event, the topic
    // link and the mention notifications all fire in this request, and the row
    // is INSERTED already marked as fanned out, so nothing later can repeat it
    // and no extra statement is spent marking it.
    //
    // A thread created SCHEDULED or PENDING REVIEW defers all three. The link
    // in a mention notification 404s behind the read gate, so that half was
    // never the leak; the payload's `excerpt` carries the first 140 characters
    // of the body, and that reached other members before the thread was
    // visible and, in the review case, before a moderator had read it. Review
    // exists so a sensitive thread is read by a moderator FIRST, so fanning out
    // at create time defeated the feature outright.
    //
    // Deferring is not suppressing: `publishThread` runs the whole fan-out when
    // the thread actually becomes visible, so nothing is lost, only delayed to
    // the instant it was always meant to happen.
    const isVisibleOnCreate = isThreadPublished(resolved);
    resolved.fannedOutAt = isVisibleOnCreate ? new Date() : null;
    const { thread, opPost, fundingRow } = await this.createWithUniqueSlug(
      authorId,
      input,
      communityId,
      resolved,
      resolvedPoll,
      photos,
    );
    // SOC-13 — the author follows their own thread from the moment it exists,
    // so the replies to a question they asked reach them without a second
    // deliberate act. Best-effort: the thread has already committed. NOT part
    // of the deferred fan-out: subscribing the author to their own thread
    // discloses the thread to nobody, and an author whose scheduled thread
    // collects a reply the minute it opens should hear about it.
    await this.subscriptions.subscribeQuietly(thread.id, authorId);
    if (isVisibleOnCreate) {
      await this.runThreadFanOut(thread, input.body);
    }
    const [byline, polls, photoRows] = await Promise.all([
      this.bylineRefs(thread, authorId),
      // Read back rather than rebuilt from `resolvedPoll`/`photos`: the echo
      // then carries the ids the client needs to vote and the ordering the
      // database actually stored, instead of a hand-assembled copy that could
      // drift from the rows behind it. Both are no-ops (one short query, or
      // none at all) for the overwhelmingly common thread with neither.
      resolvedPoll
        ? pollViewsByThread(
            this.threads.manager,
            [thread.id],
            authorId,
            viewerIsModerator,
          )
        : Promise.resolve(new Map<string, ForumPollView>()),
      photos.length
        ? photoRowsByPost(this.threads.manager, [opPost.id])
        : Promise.resolve(new Map<string, ForumPostPhoto[]>()),
    ]);
    // The author has just created the OP and cannot have voted on it yet, so
    // `myVote` is 0 by construction — no vote lookup needed for this echo. The
    // fresh OP is live (not tombstoned/edited), so its card flags follow from
    // authorship + the viewer's own moderator role.
    return toForumThreadResponse(
      thread,
      byline.author,
      { userId: authorId, isModerator: viewerIsModerator },
      opPost,
      0,
      // The author was just auto-subscribed above, so the echo can say so
      // without a read-back.
      true,
      // Nothing has moderated a post created a moment ago, and there is no
      // watermark to count against yet — both explicit only because
      // `coAuthor` sits behind them.
      undefined,
      null,
      byline.coAuthor,
      photoRows.get(opPost.id) ?? [],
      polls.get(thread.id) ?? null,
      fundingRow,
      await this.communityArchiveStampOf(thread),
    );
  }

  /**
   * THE DEFERRED FAN-OUT, RUN EXACTLY ONCE, FOR ONE THREAD.
   *
   * A thread created scheduled or pending review is inserted with
   * `fanned_out_at` NULL, meaning "this thread still owes the forum its
   * announcement". This is the only thing that pays that debt, and the only
   * thing that may: `create` runs `runThreadFanOut` directly and only for a
   * thread that was already visible on insert, where the insert itself is the
   * claim.
   *
   * ## Why it is safe under concurrent requests
   *
   * The claim is ONE conditional statement:
   *
   *     UPDATE forum_thread SET fanned_out_at = now()
   *      WHERE id = $1 AND fanned_out_at IS NULL
   *
   * and the fan-out runs only for the caller whose statement reports ONE
   * affected row. Two requests that observe the same thread becoming visible in
   * the same millisecond both issue it; Postgres takes a row lock, so the
   * second one blocks, and when it proceeds under READ COMMITTED it
   * re-evaluates its `WHERE` against the value the first one COMMITTED. The
   * predicate no longer holds, it matches zero rows, and that caller returns
   * without fanning out. There is no window between "check" and "write" for a
   * second request to slip through, because there is no separate check: the
   * predicate and the write are the same statement. Nothing here needs an
   * advisory lock, a transaction, or a second table.
   *
   * The early `fannedOutAt !== null` return above the claim is a cheap
   * short-circuit for the common case, NOT the correctness guarantee — it reads
   * an in-memory field that may be stale by the time it is read, which is
   * exactly why the database re-asks the same question atomically.
   *
   * The guarantee is therefore AT MOST ONCE, deliberately. The three side
   * effects behind it are all best-effort by construction (the event bus is
   * fire-and-forget, `linkThread` never throws, `mentions.notify` swallows its
   * own failures), so claiming before fanning out cannot lose an answer anybody
   * is waiting on, while claiming after would let a crash between the two send
   * the same mention twice.
   *
   * ## Why there is no cron
   *
   * There is none in this module, and a scheduled thread does not need one:
   * `magazine_article.publishedAt` set the precedent that THE READ GATE IS THE
   * SCHEDULER. A future `published_at` hides the thread from every member-facing
   * path on its own, so "it is time" is a fact any request can observe. This is
   * called from `loadOr404`/`loadByIdOr404` — every by-slug and by-id read AND
   * every write that goes through them — and from `reviewThread` when a
   * moderator approves. The first of those to see a visible thread that still
   * owes its fan-out pays the debt, once, for everybody.
   *
   * Returns whether THIS call is the one that fanned out, which is what the
   * specs assert on.
   */
  async publishThread(threadId: string): Promise<boolean> {
    const thread = await this.threads.findOne({ where: { id: threadId } });
    if (!thread) return false;
    return this.publishLoadedThread(thread);
  }

  /**
   * `publishThread` for a caller that already holds the row, so the common case
   * (a thread that fanned out long ago) costs no query at all.
   */
  private async publishLoadedThread(thread: ForumThread): Promise<boolean> {
    // Already paid. Cheap, in-memory, and the reason this can sit on the hot
    // read path: every thread on the forum but a handful answers here.
    if (thread.fannedOutAt !== null) return false;
    // A withdrawn thread announces nothing. Without this, a moderator opening a
    // scheduled thread its author had already withdrawn (staff reads pass
    // `includeDeleted`) would fan out a thread nobody can read.
    if (thread.deletedAt !== null) return false;
    // Not yet: still scheduled ahead, or still pending, or rejected. The debt
    // stays owed and the next observer asks again.
    if (!isThreadPublished(thread)) return false;
    // Not yet either: its community's archive holds it (ENG-765, decision 8).
    // Nothing is claimed, so the profile activity, the topic link, the
    // co-author credit notice and the @mentions all wait for the first read
    // after an unarchive, which pays the debt once.
    if (await this.isHeldByArchive(thread)) return false;

    const claim = await this.threads
      .createQueryBuilder()
      .update(ForumThread)
      .set({ fannedOutAt: () => 'now()' })
      .where('id = :id AND fanned_out_at IS NULL', { id: thread.id })
      .execute();
    if (claim.affected !== 1) return false;
    // Keep the in-memory row honest for whatever the caller does next with it
    // (an echo, a second gate check). The exact instant is the database's; this
    // only has to be non-null.
    thread.fannedOutAt = new Date();

    // The body lives on the opening post, not on the thread, so the deferred
    // fan-out has to read it back — `create` had it in hand and this does not.
    // A tombstoned OP yields no body, which quietly turns the mention fan-out
    // off: an author who withdrew their own opening post before the thread went
    // live has unsaid what the excerpt would have quoted.
    const opPost = await this.posts.findOne({
      where: { threadId: thread.id, isOp: true },
    });
    const body = opPost && !opPost.deletedAt ? opPost.body : '';
    // Wrapped, unlike `create`'s inline call, because this one sits on the READ
    // path: a listener that throws must never turn somebody opening a thread
    // into a 500. The claim has already committed, so a failure here loses the
    // announcement rather than repeating it, which is the at-most-once trade
    // this method's docstring makes deliberately.
    try {
      await this.runThreadFanOut(thread, body);
    } catch (error) {
      this.logger.warn(
        `Deferred fan-out failed for forum thread ${thread.slug}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    return true;
  }

  /**
   * ENG-765: whether `thread` is held by its community's archive
   * (`isThreadHeldByArchive`). A thread in no community, or one that already
   * announced itself, answers false on its own columns with no read, which is
   * every thread on a read path but the few still owing their fan-out. A
   * missing community row answers false here; the community gate already
   * fails it closed.
   */
  private async isHeldByArchive(thread: ForumThread): Promise<boolean> {
    return isThreadHeldByArchive(
      thread,
      await this.communityArchiveStampOf(thread),
    );
  }

  /**
   * ENG-770: the archive stamp of `thread`'s own community, which the hold
   * (`isThreadHeldByArchive`) and every thread response read. Null with no
   * read for a thread in no community, or one that already announced
   * itself, since the archive never holds either; null too for a live or
   * missing community row (the community gate fails a missing one closed).
   */
  private async communityArchiveStampOf(
    thread: ForumThread,
  ): Promise<Date | null> {
    if (!thread.communityId || thread.fannedOutAt !== null) return null;
    const community = await this.threads.manager.findOne(Community, {
      where: { id: thread.communityId },
      select: { id: true, archivedAt: true },
    });
    return community?.archivedAt ?? null;
  }

  /**
   * ENG-770: `communityArchiveStampOf` for a page of threads, keyed by
   * community id, in one read. Only the communities of threads still owing
   * their announcement are asked about, and only archived ones come back, so
   * a page of announced threads costs no query at all.
   */
  private async communityArchiveStampsOf(
    rows: ForumThread[],
  ): Promise<Map<string, Date>> {
    const communityIds = [
      ...new Set(
        rows
          .filter((row) => row.fannedOutAt === null)
          .map((row) => row.communityId)
          .filter((communityId): communityId is string => communityId !== null),
      ),
    ];
    if (communityIds.length === 0) return new Map<string, Date>();
    const archivedCommunities = await this.threads.manager.find(Community, {
      where: { id: In(communityIds), archivedAt: Not(IsNull()) },
      select: { id: true, archivedAt: true },
    });
    const archiveStampByCommunity = new Map<string, Date>();
    for (const community of archivedCommunities) {
      if (community.archivedAt != null) {
        archiveStampByCommunity.set(community.id, community.archivedAt);
      }
    }
    return archiveStampByCommunity;
  }

  /**
   * The three announcements a newly visible thread makes, in one place so the
   * create path and the deferred path cannot drift.
   *
   * All three are best-effort and none may throw back at the caller: by the
   * time this runs the thread has committed, and a failed notification must
   * never look like a failed post.
   *
   * EACH ONE IS SCOPED TO WHO CAN READ THE THREAD AND WHO IS SHOWN WRITING IT
   * (ENG-418). A thread in a gated community, or in a space, is readable by
   * its roster alone, so it announces nothing on the author's public profile,
   * links into no topic page, and sends no excerpt of its body to a member
   * the gate would refuse. A thread whose author is masked (anonymous, or
   * posted as QueerPulse Official) must not tie the author's own profile or
   * name to it, so it records no profile activity and its mention payloads
   * carry no `actorId`.
   */
  private async runThreadFanOut(
    thread: ForumThread,
    body: string,
  ): Promise<void> {
    const isForumWide = await this.isThreadForumWide(thread);
    const isAuthorMasked = thread.isAnonymous || thread.isOfficial;
    // An erased author (ENG-494) has no profile to record activity on and
    // nobody to name as the actor.
    const authorId = thread.authorId;
    // Public profile activity for the author. Fire-and-forget on the event bus
    // (a listener failure must never affect thread creation; see profiles
    // `ActivityListener`). The activity row is public, so it is recorded only
    // for a thread every member can open, under the author's own name.
    if (authorId !== null && !isAuthorMasked && isForumWide) {
      this.eventEmitter.emit(FORUM_THREAD_CREATED, {
        authorId,
        threadSlug: thread.slug,
        title: thread.title,
      } satisfies ForumThreadCreatedEvent);
    }
    // DISC-5, best-effort and never throws (see
    // `TopicPostLinkService.linkThread`); a matching tag materializes a
    // `topic_post` row and fans out DISC-3's topic-follow notification
    // (`TOPIC_POST_LINKED`, topics module). A topic page is open to every
    // member, so only a forum-wide thread belongs on one.
    if (isForumWide) {
      await this.topicPostLink.linkThread(thread, body);
    }
    // PRD-408. The credited co-author hears about the credit here, with the
    // rest of the announcement, so a scheduled or pending thread names nobody
    // before it is visible. Never throws (see `notifyCoAuthorOfCredit`).
    await this.notifyCoAuthorOfCredit(thread, isAuthorMasked);
    // No body, nothing to have mentioned anybody in. Guarded rather than left
    // to `extractMentions` returning nothing, so the intent is on the page.
    // An erased author's opening post went with their account, so a null
    // author has no body here either; the null check keeps `notify` typed.
    if (!body || authorId === null) return;
    // The second argument stays the real author: `notify` uses it only for
    // the block filter and to skip a self-mention. What the bell and the push
    // show as the actor comes from `payload.actorId` alone, so a masked
    // author's payload leaves it out. An anonymous, non-official thread also
    // carries the `MASKED_ACTOR_PAYLOAD_KEY` flag (SEC-05, as a reply by the
    // hidden author does), which drops the block and mute gate keyed on the
    // writer: a mentioned member who blocked or muted them would otherwise be
    // skipped, and the missing notification would confirm who wrote it.
    const mentionActorPayload: { actorId?: string; isActorMasked?: true } =
      thread.isAnonymous && !thread.isOfficial
        ? { isActorMasked: true }
        : isAuthorMasked
          ? {}
          : { actorId: authorId };
    await this.mentions.notify(body, authorId, {
      ...mentionActorPayload,
      source: 'forum',
      threadSlug: thread.slug,
      ...(isForumWide ? { excerpt: truncateCharacters(body, 140) } : {}),
    });
  }

  /**
   * PRD-408. Tells the member credited as the thread's co-author that their
   * name is now on it, with a link to the thread, where the "remove my name"
   * action lives. The notice is the consent step: there is no acceptance
   * before the credit shows, and removing the name is the opt-out.
   *
   * Held to the thread's audience (`forumThreadAudience`): a co-author who
   * cannot open the thread (a block either way with the author, or a gated
   * roster `create` would already have refused) gets no row, so the title
   * never reaches somebody the thread would 404 for. Blocks are covered there
   * and in `resolveCoAuthorId`, so `create` gets NO `actorId` argument: that
   * argument would only add the mute gate, and a mute must not silence the
   * one notice that tells a member their name is on somebody's thread. The
   * payload still carries `actorId` so the row names the author, except on a
   * masked byline (anonymous or QueerPulse Official), the same rule the
   * mention fan-out above follows.
   *
   * Best-effort and NEVER THROWS: it runs after the thread has committed, on
   * the create path and on the read path that pays a deferred fan-out.
   */
  private async notifyCoAuthorOfCredit(
    thread: ForumThread,
    isAuthorMasked: boolean,
  ): Promise<void> {
    const { authorId, coAuthorId } = thread;
    if (authorId === null || coAuthorId === null || coAuthorId === authorId) {
      return;
    }
    try {
      const audience = await this.mentions.forumThreadAudience(thread.slug, [
        coAuthorId,
      ]);
      if (!audience.has(coAuthorId)) return;
      await this.notifications.create(
        coAuthorId,
        NotificationType.ForumCoAuthorCredit,
        {
          source: 'forum',
          threadSlug: thread.slug,
          threadTitle: thread.title,
          ...(isAuthorMasked ? {} : { actorId: authorId }),
        },
      );
    } catch (error) {
      this.logger.warn(
        `Co-author credit notice failed for forum thread ${thread.slug}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /**
   * Can every active member read this thread (ENG-418)? True for a thread
   * that belongs to no community. For a community thread, the community must
   * first be open to a reader with no role in it (SEC-168,
   * `forumCommunityOpenToEveryoneSql`): its row exists, no moderator has
   * taken it down, it is not archived, and a space's parent is live and up.
   * Past that, a cross-posted thread counts (the town square carries it by
   * the author's choice, see `applyCommunityAccessFilter`), and so does a
   * thread in a top-level `public` community. A space never counts by tier,
   * even a public one: its threads reach a reader only through their
   * standing in it, the same rule `applyCommunityAccessFilter` applies.
   *
   * Runs against the `communities` entity via the thread repo's shared entity
   * manager, as `isCommunityThreadHiddenFrom` does, so `ForumModule` needs no
   * extra repository registration.
   *
   * NEVER THROWS. `create` runs the fan-out after the thread has committed,
   * so a failed probe there would answer 500 for a thread that exists, and a
   * retry would post it twice. A failed probe is logged and answers false,
   * the privacy-safe reading: the thread announces itself as gated (no
   * profile activity, no topic link, no mention excerpt).
   */
  private async isThreadForumWide(thread: ForumThread): Promise<boolean> {
    if (thread.communityId === null) return true;
    try {
      const probe = this.threads.manager
        .createQueryBuilder(Community, 'com')
        .where('com.id = :communityId', { communityId: thread.communityId })
        .andWhere(forumCommunityOpenToEveryoneSql('"com"."id"'));
      if (!thread.crossPosted) {
        probe
          .andWhere('com.accessTier = :publicTier', {
            publicTier: AccessTier.Public,
          })
          .andWhere('com.parentId IS NULL');
      }
      return await probe.getExists();
    } catch (error) {
      this.logger.warn(
        `Forum-wide probe failed for forum thread ${thread.slug}; announcing it as gated: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return false;
    }
  }

  /**
   * A thread may not close before it opens.
   *
   * IN THE SERVICE, NOT ON THE DTO, and the reason is the same one
   * `parseScheduledInstant` gives for the future/one-year window living here.
   * The comparison itself is clock-free and a class-validator cross-field rule
   * could express it — but only for the half of the cases where BOTH fields
   * arrived. An omitted `publishAt` means "now", which is a value the DTO
   * cannot see and the service has already resolved by the time it gets here,
   * so a DTO rule would answer one shape of the question and silently pass the
   * other. One check, on two parsed `Date`s, after both defaults have been
   * applied, answers all of it. `EventsService.assertScheduleValid` is the
   * precedent, including the shape of the message.
   *
   * Equality is rejected along with inversion: a thread that closes at the
   * instant it opens is closed on arrival, which is the state this exists to
   * prevent rather than an edge of it.
   */
  private assertClosesAfterPublish(
    publishedAt: Date,
    closesAt: Date | null,
  ): void {
    if (!closesAt) return;
    if (closesAt.getTime() <= publishedAt.getTime()) {
      throw new BadRequestException(
        'closesAt must be after the thread is published',
      );
    }
  }

  /**
   * GET /admin/forum/review — the moderator queue of threads waiting on a
   * decision, newest first.
   *
   * Pages through `cursorPaginate`'s default `(createdAt, id)` keyset, which is
   * why `AddForumThreadPublishLifecycle1817310000000` builds
   * `IDX_forum_thread_review_pending_created_at_id` partial on exactly
   * `review_state = 'pending'` and descending on exactly those two columns.
   *
   * NEWEST FIRST rather than oldest first, which is worth saying because a
   * review queue is the kind of thing that usually reads oldest first. This one
   * is not an SLA queue: there is no promised turnaround on a thread its author
   * chose to hold back, nothing expires, and the console's own
   * `oldestWaitingAt` already surfaces the backlog's age. Matching the forum's
   * own `new` sort keeps one mental model of "the thread list, filtered".
   *
   * WITHDRAWN THREADS ARE EXCLUDED. An author who submits a thread for review
   * and then deletes it has answered the question themselves, and a moderator
   * cannot usefully approve a thread that no longer exists.
   *
   * The mapper runs with `viewerIsModerator: true` because only moderators
   * reach this route, which is also what lets it render threads no member-facing
   * read path would return.
   */
  async listPendingReview(
    user: CurrentUserData,
    cursor: string | undefined,
    limit: number | undefined,
  ): Promise<CursorPage<ForumReviewQueueRow>> {
    const qb = this.threads
      .createQueryBuilder('t')
      .where('t.review_state = :pendingReview', {
        pendingReview: REVIEW_STATE_PENDING,
      })
      .andWhere('t.deleted_at IS NULL');
    const page = await cursorPaginate(
      qb,
      cursor,
      limit ?? DEFAULT_LIMIT,
      't',
      true,
    );
    const [responses, communityById, fundingFactsByThread] = await Promise.all([
      this.toThreadResponses(page.rows, user.userId, true),
      this.reviewQueueCommunities(page.rows),
      // Funding & Grants: one batch of fundraiser facts for the page. An ask
      // whose author erased their account is absent from the map.
      this.funding.reviewFactsFor(page.rows),
    ]);
    const communityIdByThreadId = new Map(
      page.rows.map((row) => [row.id, row.communityId]),
    );
    const data = responses.map((response) => {
      const communityId = communityIdByThreadId.get(response.id) ?? null;
      return {
        ...response,
        community: communityId
          ? (communityById.get(communityId) ?? null)
          : null,
        fundingReview: fundingFactsByThread.get(response.id) ?? null,
      };
    });
    return {
      data,
      pageInfo: { nextCursor: page.nextCursor, hasMore: page.hasMore },
    };
  }

  /**
   * The community each queued thread was written in, so a reviewer can see
   * "In {community}" beside it (PRD-461). ONE query for the whole page, keyed
   * by community id, and only the two columns the row shows. A thread with no
   * community is simply absent from the map.
   */
  private async reviewQueueCommunities(
    rows: ForumThread[],
  ): Promise<Map<string, ForumReviewQueueCommunity>> {
    const communityIds = [
      ...new Set(
        rows
          .map((row) => row.communityId)
          .filter((communityId): communityId is string => communityId != null),
      ),
    ];
    if (!communityIds.length) return new Map();
    const communities = await this.threads.manager.find(Community, {
      where: { id: In(communityIds) },
      select: { id: true, slug: true, name: true },
    });
    return new Map(
      communities.map((community) => [
        community.id,
        { slug: community.slug, name: community.name },
      ]),
    );
  }

  /**
   * POST /admin/forum/threads/:slug/review — a moderator's verdict on a thread
   * its author held back (`CreateThreadDto.submitForReview`).
   *
   * APPROVING hands the thread straight to the step-1 publish path, so the
   * fan-out it has been owing since it was created goes out now: the author's
   * profile activity, the topics link and its follow notifications, and the
   * @mentions in the opening post, with the excerpt finally reaching other
   * members at the moment a moderator has actually read it. If the author ALSO
   * scheduled the thread for later, `publishLoadedThread` declines (the thread
   * is approved but not yet visible) and the debt stays owed until its instant
   * arrives, which is the correct reading of two independent gates.
   *
   * REJECTING leaves the thread invisible to everyone but its author and staff.
   * Nothing is deleted: `review_state = 'rejected'` fails the read gate exactly
   * as `pending` does, the author keeps their own thread and the reviewer's
   * note, and a rejection is therefore reversible by a human rather than by a
   * restore.
   *
   * ONE DECISION PER THREAD. Anything that is not still `pending` is a 409, so
   * two moderators opening the queue together cannot both decide, an approval
   * cannot be walked back into a rejection through this route, and the author's
   * notification cannot be written twice.
   */
  async reviewThread(
    slug: string,
    user: CurrentUserData,
    approve: boolean,
    note?: string,
  ): Promise<ForumThreadResponse> {
    // The route's own guard already refuses anyone else; repeated here for the
    // same reason `setLocked` repeats it, so the service cannot be reached
    // through a future caller that forgets the decorator.
    if (!isModeratorRole(user.role)) {
      throw new ForbiddenException('Only a moderator can review threads');
    }
    const thread = await this.loadOr404(slug, undefined, {
      // A pending thread is by definition not visible, so the review path has
      // to reach past the gate it is deciding. A WITHDRAWN one is not
      // reachable: its author has already answered the question.
      includeUnpublished: true,
    });
    if (thread.reviewState !== REVIEW_STATE_PENDING) {
      throw new ConflictException('This thread is not waiting on a review');
    }
    // An approval adds a whole new thread to an archived community and sends
    // its announcements, so the archive refuses it (ENG-764), for every
    // moderator. Rejecting stays open: it keeps the thread out of sight.
    // Checked before the verdict, the audit row and the author's notification.
    if (approve) {
      await assertThreadCommunityNotArchived(
        this.threads.manager,
        thread.communityId,
      );
    }
    thread.reviewState = approve
      ? REVIEW_STATE_APPROVED
      : REVIEW_STATE_REJECTED;
    await this.dataSource.transaction(async (manager) => {
      await manager.save(thread);
      // Funding & Grants: the approval date backs "Checked by moderators on
      // {{date}}" and the 90-day auto-end. Stamped on every approval, so an
      // ask re-approved after an edit shows the latest check, and written in
      // the same transaction as the verdict so the two commit together. This
      // is the only path that approves a thread.
      if (approve && thread.kind === 'ask') {
        await this.funding.markAskApproved(manager, thread.id, new Date());
      }
    });
    await this.auditThreadAction(
      user,
      approve
        ? THREAD_AUDIT_ACTIONS.reviewApproved
        : THREAD_AUDIT_ACTIONS.reviewRejected,
      thread,
      note,
    );
    if (approve) {
      // The deferred fan-out, finally. No-ops when the author also scheduled
      // the thread ahead, and idempotent regardless.
      await this.publishLoadedThread(thread);
    }
    await this.notifyAuthorOfReview(thread, approve, note);
    const [byline, op] = await Promise.all([
      this.bylineRefs(thread, user.userId),
      this.resolveOp(thread.id, user.userId, isModeratorRole(user.role)),
    ]);
    return toForumThreadResponse(
      thread,
      byline.author,
      { userId: user.userId, isModerator: true },
      op.opPost,
      op.myVote,
      // Same as every other staff echo on this service: nothing here resolves
      // the reviewer's own subscription or a read watermark, and null is "no
      // unread information", never "nothing new".
      false,
      op.moderation,
      null,
      byline.coAuthor,
      op.opPhotos,
      op.poll,
      op.fundingRow,
      await this.communityArchiveStampOf(thread),
    );
  }

  /**
   * Tells the author what was decided. Best-effort: the verdict has already
   * committed, and a notification that fails must not turn a completed review
   * into a 500 a moderator would then retry into a 409.
   *
   * NO ACTOR, so the bell reads as the platform speaking and no block or mute
   * between the author and the reviewing moderator can swallow it. The payload
   * carries the author's own thread title and the reviewer's optional note, and
   * nothing of the thread's body: it is the author's own text and they are
   * holding it.
   */
  private async notifyAuthorOfReview(
    thread: ForumThread,
    approve: boolean,
    note?: string,
  ): Promise<void> {
    // An erased author (ENG-494) has nobody left to tell.
    const authorId = thread.authorId;
    if (authorId === null) return;
    try {
      await this.notifications.create(
        authorId,
        NotificationType.ForumThreadReviewed,
        {
          source: 'forum',
          threadSlug: thread.slug,
          title: thread.title,
          decision: approve ? 'approved' : 'rejected',
          ...(note ? { reviewNote: note } : {}),
        },
      );
    } catch (error) {
      this.logger.warn(
        `Failed to notify ${authorId} of the review verdict on forum thread ${thread.slug}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /**
   * Shared with `ForumPostsService` — 404s a thread lookup by slug.
   *
   * When `viewerId` is supplied, a thread whose author is blocked in either
   * direction is also 404 — the same "don't leak existence" shape
   * `CommunityPostsService.assertViewable` uses for private communities, so a
   * blocked author's thread can't be reached by guessing its slug either.
   *
   * Also gates community access: a thread scoped to a community on any tier
   * but `public` 404s for a viewer who isn't on that community's roster (again
   * mirroring `CommunityPostsService.assertViewable`), so a gated community's
   * threads and their posts can't be read by a non-member who guesses or holds
   * the slug. Because `ForumPostsService.reply`/read paths load through here
   * with the viewer's id, this closes the thread-detail AND post-list leak in
   * one place. Threads with a null `communityId` (flat/global) belong to no
   * roster and stay reachable by everyone, as do threads in a `public`
   * community. Privileged callers
   * (moderator lock/pin) pass `bypassCommunityAccess` so they can still act on
   * a thread in a community they don't happen to be a member of.
   *
   * The community gate also carries the community's own closures (SEC-166):
   * a community a moderator took down hides its threads from everyone but
   * its own staff, and an archived one hides them from everyone off its
   * roster, cross-posted threads included. A thread whose community row is
   * missing hides from everyone but a caller passing `bypassCommunityAccess`
   * (ENG-745). See `isCommunityThreadHiddenFrom`.
   *
   * Deliberately checks blocks only, not mutes: a mute is a soft silence that
   * keeps content out of feeds and lists (see `BlockFilterService.isMutedBy`),
   * not a hard severance — a muted member's thread stays reachable if the
   * viewer navigates to it directly.
   *
   * Also 404s a thread its author withdrew or a moderator took down
   * (PRD-160), so a link someone already holds stops working the moment the
   * thread is deleted, and the browse list and the direct read agree about what
   * exists. `includeDeleted` is for the callers that must still reach one: the
   * staff detail read, the staff moderation actions, and `deleteThread` itself
   * (which needs a repeated delete to be idempotent rather than a 404).
   *
   * And 404s a thread that is scheduled for later or waiting on a review
   * (`isThreadPublished`) — for everybody EXCEPT its own author, who needs no
   * flag, and staff, who pass `includeUnpublished`. This is the single-row half
   * of the read gate the browse paths carry as `FORUM_THREAD_VISIBLE_SQL`, and
   * `applyPublishedThreadGate` explains why the author's bypass is applied here
   * rather than as an OR arm on the browse query.
   */
  async loadOr404(
    slug: string,
    viewerId?: string,
    options?: ThreadVisibilityOptions,
  ): Promise<ForumThread> {
    const thread = await this.threads.findOne({ where: { slug } });
    if (!thread) {
      throw new NotFoundException('Thread not found');
    }
    await this.assertVisibleOr404(thread, viewerId, options);
    // The read gate IS the scheduler: this request has just observed whether
    // the thread is visible, so it is also the cheapest honest moment to pay
    // any fan-out the thread still owes. Costs nothing but an in-memory null
    // check for every thread that has already fanned out, which is all of them
    // but the handful that were scheduled or held for review.
    await this.publishLoadedThread(thread);
    return thread;
  }

  /**
   * `loadOr404` addressed by id instead of slug, under exactly the same
   * visibility contract (read that docstring; every rule there applies here).
   *
   * Exists for the callers that hold a post rather than a slug —
   * `ForumPostsService.assertCanVote` is the first (ENG-133). Voting had no
   * visibility check at all, and re-deriving one at the vote endpoint would
   * have meant a second, quietly diverging copy of the deleted-thread, block
   * and gated-community rules. Both entry points share
   * `assertVisibleOr404`, so there is one set of rules and one place to change
   * them.
   */
  async loadByIdOr404(
    threadId: string,
    viewerId?: string,
    options?: ThreadVisibilityOptions,
  ): Promise<ForumThread> {
    const thread = await this.threads.findOne({ where: { id: threadId } });
    if (!thread) {
      throw new NotFoundException('Thread not found');
    }
    await this.assertVisibleOr404(thread, viewerId, options);
    // Same deferred-fan-out hook as `loadOr404`; see it for why this sits on
    // the read path.
    await this.publishLoadedThread(thread);
    return thread;
  }

  /** The visibility gates `loadOr404` documents, shared with `loadByIdOr404`. */
  private async assertVisibleOr404(
    thread: ForumThread,
    viewerId?: string,
    options?: ThreadVisibilityOptions,
  ): Promise<void> {
    if (thread.deletedAt && !options?.includeDeleted) {
      throw new NotFoundException('Thread not found');
    }
    // The scheduled/under-review gate, as a row check rather than a SQL arm.
    // This is where the AUTHOR's bypass lives, and why it lives here: a single
    // read has no ORDER BY and so no keyset to lose, while the same bypass
    // expressed as an `OR author_id = :viewerId` arm on the browse query would
    // cost every viewer both partial-index seeks (see
    // `applyPublishedThreadGate`). Staff pass `includeUnpublished`.
    // A thread its community's archive holds (ENG-765) fails the same gate,
    // with the same two bypasses: it is a scheduled thread that has not gone
    // live yet.
    if (
      !options?.includeUnpublished &&
      thread.authorId !== viewerId &&
      (!isThreadPublished(thread) || (await this.isHeldByArchive(thread)))
    ) {
      throw new NotFoundException('Thread not found');
    }
    // An erased author (ENG-494) blocks nobody, so there is no pair to check.
    // The hidden author of an anonymous, non-official thread is not checked
    // either: a 404 on it would confirm who wrote it (see
    // `THREAD_AUTHOR_FILTER_COLUMN_SQL`).
    if (
      viewerId &&
      thread.authorId !== null &&
      !(thread.isAnonymous && !thread.isOfficial) &&
      (await this.blockFilter.isBlockedEitherWay(viewerId, thread.authorId))
    ) {
      throw new NotFoundException('Thread not found');
    }
    // The community gate (`isCommunityThreadHiddenFrom`): the community's
    // own takedown, archive and parent closures, then its access tier. A
    // cross-posted thread skips the tier half only (PRD-407): its author
    // chose to show it to the whole forum, which is the same row the browse
    // list admits through `applyCommunityAccessFilter`, while an archive or
    // a takedown still closes it with the rest of the community (SEC-166).
    // A platform moderator passes `bypassCommunityAccess` and skips all of
    // it, so a reported thread stays reviewable.
    if (
      viewerId &&
      !options?.bypassCommunityAccess &&
      thread.communityId &&
      (await this.isCommunityThreadHiddenFrom(
        { communityId: thread.communityId, crossPosted: thread.crossPosted },
        viewerId,
      ))
    ) {
      throw new NotFoundException('Thread not found');
    }
  }

  /**
   * Shared with `ForumPostsService.reply`: a thread scoped to a community
   * takes replies from that community's ROSTER only.
   *
   * `create` has always required membership (`assertMemberBySlug`), and
   * `loadOr404`'s access gate keeps a GATED community's threads out of a
   * non-member's reach entirely: every tier but `public` closes its content to
   * anyone off the roster, so the only thread a non-member can read at all is
   * one in a `public` community. This closes the remaining half (BE-COM-05):
   * on the `public` tier the thread is readable by any signed-in member, but
   * writing into it is a roster action, exactly as it is for the community's
   * own post feed (`CommunityPostsService.assertMember` on every write, while
   * its `assertViewable` lets a non-member READ a `public` community's board
   * and nothing more).
   *
   * A flat/global thread (`communityId: null`) has no roster, so this is a
   * no-op for the forum's ordinary threads.
   *
   * A CROSS-POSTED thread is held to the roster too (PRD-407). Cross-posting
   * widens who can READ a community thread to the whole forum, and replies
   * and poll votes stay with the community that owns it. A non-member who
   * opens one gets the 403 below, whose copy already says why.
   *
   * A community a moderator has TAKEN DOWN takes no new replies or poll
   * votes from anyone but its own staff, and says so with the same 404 its
   * board answers (`assertCommunityNotTakenDown`). That check runs before the
   * roster check, so a non-member learns nothing more than a member does.
   *
   * An ARCHIVED community takes no new replies or poll votes from anyone,
   * its own staff included (SEC-166), the same shut write side
   * `CommunityPostsService.assertNotArchived` gives its board. Its roster
   * still reads every thread; the 403 carries
   * `FORUM_COMMUNITY_ARCHIVED_CODE` so the client can say why.
   *
   * A thread whose community row is gone answers the read gate's 404
   * (ENG-745): `forum_thread.community_id` has no foreign key, so this fails
   * closed.
   */
  async assertCanReplyInThread(
    thread: ForumThread,
    userId: string,
  ): Promise<void> {
    if (!thread.communityId) return;
    const community = await this.threads.manager.findOne(Community, {
      where: { id: thread.communityId },
      select: { id: true, slug: true, archivedAt: true },
    });
    if (!community) {
      throw new NotFoundException('Thread not found');
    }
    await this.assertCommunityNotTakenDown(
      { id: thread.communityId, slug: community.slug },
      userId,
    );
    if (community.archivedAt != null) {
      throw forumCommunityArchivedException();
    }
    if (!(await this.membership.isMember(thread.communityId, userId))) {
      throw new ForbiddenException(
        'Only members of this community can reply in its threads',
      );
    }
  }

  /**
   * 404 when a moderator has hidden or removed the community itself, unless
   * the caller is its owner, co-owner or mod. The takedown half of
   * `assertCommunityInteriorReadable`, which closes the community's board
   * and roster the same way, so its threads cannot be written into while the
   * community reads as gone. Staff keep writing, as they keep reading.
   */
  private async assertCommunityNotTakenDown(
    community: { id: string; slug: string },
    userId: string,
  ): Promise<void> {
    const moderation = await this.contentModeration.stateFor(
      COMMUNITY_MODERATION_SUBJECT_TYPE,
      community.slug,
    );
    if (!moderation.hidden && !moderation.removed) return;
    if (await this.membership.isOwnerOrMod(community.id, userId)) return;
    throw new NotFoundException('Community not found');
  }

  /**
   * Called by `ForumPostsService.reply` on every new reply: bumps
   * `replyCount` (atomic increment) and refreshes `lastActivityAt` to now —
   * the two fields the frontend's "recently active" thread sort and reply
   * badge depend on.
   */
  async markActivity(
    threadId: string,
    existingManager?: EntityManager,
  ): Promise<void> {
    // Atomic SQL increment (never a read-modify-write, which would lose bumps
    // under concurrent replies) plus a `lastActivityAt` refresh — the two
    // fields the "recently active" sort/badge depend on.
    const run = async (manager: EntityManager): Promise<void> => {
      await manager.increment(ForumThread, { id: threadId }, 'replyCount', 1);
      await manager.update(
        ForumThread,
        { id: threadId },
        { lastActivityAt: new Date() },
      );
    };
    // Run inside the caller's transaction when given one — `reply()` passes
    // its manager so the reply insert and this count bump commit together (a
    // crash between them would otherwise drift `replyCount`). Standalone
    // callers get their own one-shot transaction.
    if (existingManager) {
      await run(existingManager);
      return;
    }
    await this.dataSource.transaction(run);
  }

  /**
   * PATCH /forum/threads/:slug — the thread's title, its tag set and/or its
   * category.
   *
   * THREE DIFFERENT PERMISSIONS, deliberately.
   *
   * The TITLE stays author-only: a moderator rewriting the words someone chose
   * is an editorial act the forum has no appeal path for.
   *
   * TAGS are author-or-moderator at any time: filing a thread under the right
   * topic is janitorial, it is what makes the archive findable, and until
   * SOC-13 the frontend never sent a tag edit at all even though the backend
   * already accepted one.
   *
   * The CATEGORY (C8/PRD-163) is author-within-`CATEGORY_MOVE_WINDOW_MS`, or
   * moderator at any time. It used to be fixed at creation with no way to move
   * it at all, which left a trans-health question filed under "General"
   * permanently invisible to everyone browsing for it, and the person who
   * mis-filed it with no recourse but to delete and repost (losing the replies).
   * The author's window is short because a category is also where a thread's
   * readers found it: moving one that has been up for a week moves it out from
   * under the people already talking in it, which is a moderator's call.
   *
   * All three fields are optional. Omitting `title` leaves it untouched (and
   * writes no edit revision); omitting `tags` leaves the tag set untouched,
   * while an explicit `[]` clears it; omitting `category` leaves it untouched.
   *
   * The title lives on the thread; edit-history is anchored to the OP post (the
   * `is_op` `ForumPost`), so a title change is snapshotted there with
   * `previousTitle` set. A tag or category move writes no revision, for the
   * reason given at `isTitleChanged` below.
   */
  async updateThread(
    slug: string,
    user: CurrentUserData,
    title?: string,
    tags?: string[],
    category?: string,
    funding?: CreateThreadFundingDto,
  ): Promise<ForumThreadResponse> {
    // Filing a thread is janitorial and a moderator may do it at any time, so
    // the scheduled/under-review gate must not put a pending guide out of their
    // reach (see `applyPublishedThreadGate` for where each bypass lives).
    const thread = await this.loadOr404(slug, user.userId, {
      includeUnpublished: isModeratorRole(user.role),
    });
    // An archived community's threads keep their title, tags, category and
    // funding details as they stood at archive (ENG-751).
    await assertThreadCommunityNotArchived(
      this.threads.manager,
      thread.communityId,
    );
    const isAuthor = thread.authorId === user.userId;
    const isModerator = isModeratorRole(user.role);
    if (title !== undefined && !isAuthor) {
      throw new ForbiddenException('Only the author can edit this thread');
    }
    if (tags !== undefined && !isAuthor && !isModerator) {
      throw new ForbiddenException(
        "Only the author or a moderator can edit this thread's tags",
      );
    }
    if (category !== undefined && !isAuthor && !isModerator) {
      throw new ForbiddenException(
        "Only the author or a moderator can change this thread's category",
      );
    }
    // Funding details follow the tag rule: author or moderator, at any time.
    if (funding !== undefined && !isAuthor && !isModerator) {
      throw new ForbiddenException(
        "Only the author or a moderator can edit this thread's funding details",
      );
    }
    // A call or a fundraiser is defined by where it lives: moved out of the
    // funding category, its details would sit on a thread no funding view
    // lists. Refused for moderators too.
    if (
      category !== undefined &&
      isFundingKind(thread.kind) &&
      !isFundingCategory(category)
    ) {
      throw fundingException('funding_kind_category_mismatch');
    }
    // The author's move window. A moderator is not bound by it, so this is
    // checked only when the caller is relying on authorship alone.
    if (
      category !== undefined &&
      !isModerator &&
      Date.now() - thread.createdAt.getTime() > CATEGORY_MOVE_WINDOW_MS
    ) {
      throw new ForbiddenException(
        'A thread can only be moved to another category in its first 24 hours. Ask a moderator to move it.',
      );
    }
    if (
      title === undefined &&
      tags === undefined &&
      category === undefined &&
      funding === undefined
    ) {
      throw new BadRequestException('Nothing to update');
    }

    // Validated before the transaction opens, against the stored row, so a
    // malformed replacement costs no write.
    const preparedFunding =
      funding !== undefined
        ? await this.funding.prepareEdit(thread, funding)
        : null;
    // The OP is the `is_op` post — one source of truth with every other path
    // (`resolveOp`/`toThreadResponses`/create), not a separate
    // oldest-by-`createdAt` lookup.
    const opPost = await this.posts.findOne({
      where: { threadId: thread.id, isOp: true },
    });
    // Snapshot the pre-edit title and persist the new one atomically: the edit
    // record, the OP post's `editedAt`, and the thread's title must all land
    // together, or a failure leaves a phantom revision for an edit that never
    // committed. `previousTitle` is captured before mutating `thread.title`.
    const previousTitle = thread.title;
    // A tags-only or category-only patch (the moderator/janitorial path) must
    // not stamp an edit revision on the OP: nothing about the post's words
    // changed, and an "edited" mark that appears because someone re-filed the
    // thread would be false on its face.
    const isTitleChanged = title !== undefined && title !== thread.title;
    // A fundraiser's title is held to the payment-details rule its body is,
    // checked against the STORED opening post before anything is written.
    if (title !== undefined && isTitleChanged) {
      this.funding.assertAskTextAllowed(thread.kind, title, opPost?.body ?? '');
    }
    if (title !== undefined) {
      thread.title = title;
    }
    // `tags` is an optional replacement set: only touch the column when the
    // caller sent the field (an explicit `[]` clears them; omitting it leaves
    // the existing tags untouched).
    // Captured before the replacement below, so the re-review rule can tell a
    // real tag change from a resend of the same set.
    const previousTags = [...thread.tags];
    if (tags !== undefined) {
      thread.tags = storedThreadTags(thread.kind, tags);
    }
    // Compared AFTER `storedThreadTags`, in order, so a resend that only
    // differs in case, a `#` or the server-owned tag changes nothing.
    const isTagsChanged =
      tags !== undefined && !haveSameTagsInOrder(previousTags, thread.tags);
    // Funding & Grants: who the re-review rule treats as the reviewer. A
    // moderator fixing someone else's fundraiser keeps it live; a moderator
    // editing their own is its author like anyone else, so the edit goes
    // back to another moderator.
    const isReviewerEdit = isModerator && !isAuthor;
    // Moving the thread is a plain column write: the category is a free-text
    // filter key (`CreateThreadDto` validates its shape, `UpdateThreadDto`
    // repeats exactly the same rules including the reserved `"all"`), and the
    // per-category counts are computed from this column on every read rather
    // than denormalized, so nothing else has to be kept in step.
    if (category !== undefined) {
      thread.category = category;
    }
    await this.dataSource.transaction(async (manager) => {
      if (opPost && isTitleChanged) {
        await manager.save(
          manager.create(ForumPostEdit, {
            postId: opPost.id,
            previousBody: opPost.body,
            previousTitle,
            editorId: user.userId,
          }),
        );
        opPost.editedAt = new Date();
        await manager.save(opPost);
      }
      if (preparedFunding) {
        await this.funding.saveEdit(manager, preparedFunding);
      }
      // An author's edit of an approved fundraiser (title, tags or funding
      // details) sends it back to the moderators, which hides it until they
      // approve it again. Only a REAL title or tag change counts; a resend of
      // the stored values keeps the ask live. Inside the edit transaction, so
      // the edit and the reset commit together. The echo below then reads
      // `reviewState: 'pending'`.
      if (isTitleChanged || isTagsChanged || preparedFunding !== null) {
        await this.funding.sendBackToReview(manager, thread, isReviewerEdit);
      }
      await manager.save(thread);
    });
    // After the commit, so a listener never hears about a rolled-back edit.
    if (preparedFunding) {
      this.funding.emitDeadlineChanged(thread, preparedFunding, user.userId);
    }

    const byline = await this.bylineRefs(thread, user.userId);
    // `opPost` (oldest post) is the OP; reuse it rather than a second lookup.
    const myVote = opPost
      ? ((
          await this.votes.findOne({
            where: { postId: opPost.id, userId: user.userId },
          })
        )?.value ?? 0)
      : 0;
    // A title/tag/category edit touches neither the poll nor the photos, but
    // the echo is what the client renders NEXT, so leaving them out would have
    // an edit blank the gallery and drop the ballot from the page until a
    // reload put them back. Resolved through the same two batched helpers every
    // other read uses, with a one-element id list.
    const [pollByThread, photosByPost, fundingByThread, opModerationStates] =
      await Promise.all([
        pollViewsByThread(
          this.threads.manager,
          [thread.id],
          user.userId,
          isModerator,
        ),
        photoRowsByPost(this.threads.manager, opPost ? [opPost.id] : []),
        // Read back after the commit, so the echo shows what was stored.
        this.funding.rowsByThread([thread.id]),
        // The OP's takedown state, the same lookup `resolveOp` makes, so this
        // echo blanks the excerpt, photos and funding details of a hidden or
        // removed OP exactly as every read path does.
        opPost
          ? this.contentModeration.statesForAnyType(
              OP_MODERATION_SUBJECT_TYPES,
              [opPost.id],
            )
          : Promise.resolve(new Map<string, ContentModerationState>()),
      ]);
    return toForumThreadResponse(
      thread,
      byline.author,
      { userId: user.userId, isModerator },
      opPost,
      myVote,
      await this.subscriptions.isSubscribed(thread.id, user.userId),
      opPost
        ? (opModerationStates.get(opPost.id) ?? OP_NOT_MODERATED)
        : OP_NOT_MODERATED,
      null,
      byline.coAuthor,
      opPost ? (photosByPost.get(opPost.id) ?? []) : [],
      pollByThread.get(thread.id) ?? null,
      fundingByThread.get(thread.id) ?? null,
      await this.communityArchiveStampOf(thread),
    );
  }

  /**
   * POST /forum/threads/:slug/funding/end: the author marks their fundraiser
   * as ended (goal reached, or closed). The thread stays readable; its
   * funding view reads `askState: 'ended'` and it leaves the `asks` view.
   */
  async endFundingAsk(
    slug: string,
    user: CurrentUserData,
    reason: AskEndedReason,
  ): Promise<ForumThreadResponse> {
    const isModerator = isModeratorRole(user.role);
    const thread = await this.loadOr404(slug, user.userId, {
      includeUnpublished: isModerator,
    });
    // No archive check (ENG-764): ending a fundraiser is an exit, so an
    // archived community stops asking for money once its author says so.
    await this.funding.endAsk(thread, user.userId, reason, new Date());
    const [byline, op, isSubscribed] = await Promise.all([
      this.bylineRefs(thread, user.userId),
      this.resolveOp(thread.id, user.userId, isModerator),
      this.subscriptions.isSubscribed(thread.id, user.userId),
    ]);
    return toForumThreadResponse(
      thread,
      byline.author,
      { userId: user.userId, isModerator },
      op.opPost,
      op.myVote,
      isSubscribed,
      op.moderation,
      null,
      byline.coAuthor,
      op.opPhotos,
      op.poll,
      op.fundingRow,
      await this.communityArchiveStampOf(thread),
    );
  }

  /**
   * Shared with `ForumPostsService.updatePostBody`, inside its transaction:
   * an opening-post edit of a fundraiser is checked for payment details and
   * sends an approved ask back to review. A no-op for every other thread.
   */
  async applyOpBodyEditRules(
    manager: EntityManager,
    threadId: string,
    nextBody: string,
    editorIsModerator: boolean,
  ): Promise<void> {
    await this.funding.onOpBodyEdit(
      manager,
      threadId,
      nextBody,
      editorIsModerator,
    );
  }

  /**
   * DELETE /forum/threads/:slug — withdraw a whole thread (PRD-160).
   *
   * WHY THIS EXISTS. "Delete" in the forum used to reach the opening POST only.
   * The thread survived it: its full title stayed on /forum, in the per-category
   * counts and in every member's feed, behind a link that still worked, with
   * just the body replaced by "[deleted]". So a member who asked where to find
   * trans-affirming healthcare, or posted a housing ask they immediately
   * regretted, could blank the words and still watch the question itself
   * broadcast to the whole platform with their name on it. Withdrawing a
   * question has to withdraw the question.
   *
   * WHO. The author, or a platform Moderator/Admin. A moderator's delete is
   * recorded in `mod_audit_logs`; an author withdrawing their own thread is not
   * a moderation action and writes no audit row. In an archived community
   * both are refused with `FORUM_COMMUNITY_ARCHIVED_CODE` (ENG-761), except
   * the author cancelling a scheduled thread the archive holds (ENG-765).
   *
   * WHAT IT TOUCHES. The thread's `deleted_at`/`deleted_by_id`, and the OP post
   * tombstoned exactly the way `ForumPostsService.tombstonePost` does it (same
   * two columns, same "don't overwrite an existing tombstone's actor" rule, so
   * a moderator takedown already on the OP keeps its own actor and stays
   * un-restorable by the author). REPLIES ARE LEFT ALONE: they are other
   * people's words, and the thread going out of every read path already takes
   * them out of view. Unlike `tombstonePost` this does not have to release an
   * accepted-answer mark, because the post being tombstoned here is the OP and
   * `setAcceptedPost` refuses to mark an OP in the first place.
   *
   * Idempotent: deleting an already-deleted thread writes nothing and echoes
   * the current state.
   */
  async deleteThread(
    slug: string,
    user: CurrentUserData,
  ): Promise<ForumThreadResponse> {
    const isModerator = isModeratorRole(user.role);
    // Loaded INCLUDING an already-deleted thread so a repeat delete is
    // idempotent rather than a puzzling 404, and with the community gate
    // bypassed for staff so a moderator can take down a thread in a Private
    // community they are not a member of (same posture as `setLocked`).
    const thread = await this.loadOr404(slug, user.userId, {
      includeDeleted: true,
      bypassCommunityAccess: isModerator,
      // A thread can be withdrawn before it ever publishes — by its author,
      // whom the gate lets through anyway, and by a moderator, who needs this.
      includeUnpublished: true,
    });
    const isAuthor = thread.authorId === user.userId;
    if (!isAuthor && !isModerator) {
      // A live thread gets the honest 403 every other forum write path gives.
      // An ALREADY-deleted one gets 404 instead: `loadOr404` hides deleted
      // threads from everyone but staff, and answering 403 here would tell a
      // stranger holding the slug that the thread exists and was withdrawn,
      // which is precisely the fact the delete was meant to retract.
      if (thread.deletedAt) {
        throw new NotFoundException('Thread not found');
      }
      throw new ForbiddenException(
        'Only the author or a moderator can delete this thread',
      );
    }
    // An archive freezes deletes too (ENG-761): withdrawing a thread changes
    // what the community's roster reads, so an archived community refuses it
    // with `FORUM_COMMUNITY_ARCHIVED_CODE` for the author and a moderator
    // alike, as the community board refuses a post delete. Checked after the
    // authorization gate, before anything is written.
    //
    // One delete stays open (ENG-765, decision 8): the author cancelling a
    // scheduled thread the archive holds. Nobody else has read it, so
    // withdrawing it changes nothing the roster reads. A moderator, and an
    // author whose thread went live before the archive, are refused as above.
    const isAuthorCancellingHeldThread =
      isAuthor && (await this.isHeldByArchive(thread));
    if (!isAuthorCancellingHeldThread) {
      await assertThreadCommunityNotArchived(
        this.threads.manager,
        thread.communityId,
      );
    }

    if (!thread.deletedAt) {
      const deletedAt = new Date();
      // One transaction: a thread marked deleted whose OP still renders its
      // body, or an OP tombstoned under a thread that is still listed, are both
      // worse than either half not happening.
      await this.dataSource.transaction(async (manager) => {
        await manager.update(
          ForumThread,
          { id: thread.id },
          { deletedAt, deletedById: user.userId },
        );
        // `deletedAt: IsNull()` in the criteria, not just in the values: an OP a
        // moderator already took down keeps that moderator as its
        // `deleted_by_id`, so `ForumPostsService.assertCanRestore` still refuses
        // to let the author lift a staff takedown by deleting and restoring
        // their own thread.
        await manager.update(
          ForumPost,
          { threadId: thread.id, isOp: true, deletedAt: IsNull() },
          { deletedAt, deletedById: user.userId },
        );
      });
      thread.deletedAt = deletedAt;
      thread.deletedById = user.userId;
      // Only a moderator taking down somebody else's thread is a moderation
      // action. An author withdrawing their own is not, and an audit trail that
      // logged it would be a log of members changing their minds.
      if (isModerator && !isAuthor) {
        await this.auditThreadAction(
          user,
          THREAD_AUDIT_ACTIONS.deleted,
          thread,
        );
      }
    }

    const [byline, op, isSubscribed] = await Promise.all([
      this.bylineRefs(thread, user.userId),
      this.resolveOp(thread.id, user.userId, isModeratorRole(user.role)),
      this.subscriptions.isSubscribed(thread.id, user.userId),
    ]);
    return toForumThreadResponse(
      thread,
      byline.author,
      { userId: user.userId, isModerator },
      op.opPost,
      op.myVote,
      isSubscribed,
      op.moderation,
      null,
      byline.coAuthor,
      op.opPhotos,
      op.poll,
      op.fundingRow,
      await this.communityArchiveStampOf(thread),
    );
  }

  /**
   * POST /forum/threads/:slug/accepted-answer — mark (or clear) the reply that
   * answers this thread (SOC-13).
   *
   * Settable by the thread's AUTHOR, and by a platform Moderator/Admin. The
   * author is the person who knows which reply actually solved their problem;
   * a moderator can resolve a thread whose author has gone quiet, which is the
   * case that otherwise leaves a useful answer permanently unmarked.
   *
   * `postId` omitted/null clears the mark. Otherwise the post must belong to
   * THIS thread, must not be the opening post (a thread cannot answer itself),
   * and must not be tombstoned (nothing useful to point at).
   */
  async setAcceptedPost(
    slug: string,
    user: CurrentUserData,
    postId: string | null | undefined,
  ): Promise<ForumThreadResponse> {
    const thread = await this.loadOr404(slug, user.userId, {
      includeUnpublished: isModeratorRole(user.role),
    });
    const isModerator = isModeratorRole(user.role);
    if (thread.authorId !== user.userId && !isModerator) {
      throw new ForbiddenException(
        'Only the thread author or a moderator can accept an answer',
      );
    }
    // The accepted answer is part of what an archive freezes (ENG-751).
    await assertThreadCommunityNotArchived(
      this.threads.manager,
      thread.communityId,
    );

    if (!postId) {
      thread.acceptedPostId = null;
    } else {
      const post = await this.posts.findOne({ where: { id: postId } });
      if (!post || post.threadId !== thread.id) {
        throw new NotFoundException('Post not found in this thread');
      }
      if (post.isOp) {
        throw new BadRequestException(
          'The opening post cannot be its own accepted answer',
        );
      }
      if (post.deletedAt) {
        throw new BadRequestException('A deleted post cannot be the answer');
      }
      thread.acceptedPostId = post.id;
    }
    await this.threads.save(thread);

    const [byline, op, isSubscribed] = await Promise.all([
      this.bylineRefs(thread, user.userId),
      this.resolveOp(thread.id, user.userId, isModeratorRole(user.role)),
      this.subscriptions.isSubscribed(thread.id, user.userId),
    ]);
    return toForumThreadResponse(
      thread,
      byline.author,
      { userId: user.userId, isModerator },
      op.opPost,
      op.myVote,
      isSubscribed,
      op.moderation,
      null,
      byline.coAuthor,
      op.opPhotos,
      op.poll,
      op.fundingRow,
      await this.communityArchiveStampOf(thread),
    );
  }

  /**
   * POST /forum/threads/:slug/follow | /unfollow — the manual Follow toggle
   * (SOC-13).
   *
   * Goes through `loadOr404` with the caller's id, so following a thread is
   * gated by exactly the same visibility rules as reading it: a private
   * community's thread cannot be followed by a non-member, and a blocked
   * author's thread cannot be followed at all. Idempotent in both directions.
   *
   * Following a thread in an archived community answers
   * `FORUM_COMMUNITY_ARCHIVED_CODE` (ENG-751): nothing new will be posted
   * there. Unfollowing stays open, so a member can still stop a thread's
   * notifications after its community is archived.
   */
  async setSubscribed(
    slug: string,
    user: CurrentUserData,
    isSubscribed: boolean,
  ): Promise<ForumThreadResponse> {
    const thread = await this.loadOr404(slug, user.userId, {
      includeUnpublished: isModeratorRole(user.role),
    });
    if (isSubscribed) {
      await assertThreadCommunityNotArchived(
        this.threads.manager,
        thread.communityId,
      );
      await this.subscriptions.subscribe(thread.id, user.userId);
    } else {
      await this.subscriptions.unsubscribe(thread.id, user.userId);
    }

    const [byline, op] = await Promise.all([
      this.bylineRefs(thread, user.userId),
      this.resolveOp(thread.id, user.userId, isModeratorRole(user.role)),
    ]);
    return toForumThreadResponse(
      thread,
      byline.author,
      { userId: user.userId, isModerator: isModeratorRole(user.role) },
      op.opPost,
      op.myVote,
      isSubscribed,
      op.moderation,
      null,
      byline.coAuthor,
      op.opPhotos,
      op.poll,
      op.fundingRow,
      await this.communityArchiveStampOf(thread),
    );
  }

  /**
   * DELETE /forum/threads/:slug/co-author: take the co-author credit off a
   * thread (PRD-408).
   *
   * The credit is written by the author alone, so the credited member had no
   * say in having their name on the thread. Either half of the byline may
   * remove it: the co-author withdrawing their name, or the author retracting
   * the credit. Anybody else gets the same 404 as a thread that does not
   * exist, so the route discloses nothing about a thread the caller has no
   * part in.
   *
   * Loaded straight by slug, past the read gates `loadOr404` applies. A
   * co-author who has since blocked the author, or who is off the roster of the
   * thread's gated community, would otherwise be refused the one action that
   * takes their name off it. The two identity checks below are the whole gate,
   * and a withdrawn thread is a 404 like everywhere else.
   *
   * Idempotent: removing a credit that is already gone writes nothing and
   * echoes the thread as it stands, for the author. For anyone else a thread
   * with no co-author has nobody to match, so it 404s.
   */
  async removeCoAuthor(
    slug: string,
    user: CurrentUserData,
  ): Promise<ForumThreadResponse> {
    const thread = await this.threads.findOne({ where: { slug } });
    if (!thread || thread.deletedAt) {
      throw new NotFoundException('Thread not found');
    }
    const isCoAuthor =
      thread.coAuthorId != null && thread.coAuthorId === user.userId;
    const isAuthor = thread.authorId === user.userId;
    if (!isCoAuthor && !isAuthor) {
      throw new NotFoundException('Thread not found');
    }
    // In an archived community the co-author removing their own name is an
    // exit and stays open; the author retracting the credit changes the
    // byline the roster reads, so the archive refuses it (ENG-764).
    if (!isCoAuthor) {
      await assertThreadCommunityNotArchived(
        this.threads.manager,
        thread.communityId,
      );
    }
    if (thread.coAuthorId != null) {
      await this.threads.update({ id: thread.id }, { coAuthorId: null });
      thread.coAuthorId = null;
    }

    const [byline, op, isSubscribed] = await Promise.all([
      this.bylineRefs(thread, user.userId),
      this.resolveOp(thread.id, user.userId, isModeratorRole(user.role)),
      this.subscriptions.isSubscribed(thread.id, user.userId),
    ]);
    return toForumThreadResponse(
      thread,
      byline.author,
      { userId: user.userId, isModerator: isModeratorRole(user.role) },
      op.opPost,
      op.myVote,
      isSubscribed,
      op.moderation,
      // No watermark is resolved on a write echo, so the unread count is null:
      // "no unread information".
      null,
      byline.coAuthor,
      op.opPhotos,
      op.poll,
      op.fundingRow,
      await this.communityArchiveStampOf(thread),
    );
  }

  /**
   * `GET /communities/:slug/pulse`'s threads lane — a community's own most
   * recent threads, newest-first. Reuses `toThreadResponses`' batched
   * author/OP/vote hydration (same shape the list/search views already
   * return) rather than inventing a lighter one. This method isn't called
   * with a specific viewer in mind (see `CommunityPulseService`, which calls
   * it once per pulse request for any roster member), so it passes a neutral
   * viewer — an empty `userId` can't match a real `authorId`/vote row, so
   * `canEdit`/`myVote`/the OP moderation flags all come back as their
   * "no permissions" defaults rather than leaking one viewer's affordances to
   * another.
   */
  async listRecentByCommunity(
    communityId: string,
    limit = 5,
  ): Promise<ForumThreadResponse[]> {
    // A query builder rather than `find()`, so this lane runs the SAME two
    // gates every other read path does through the same two helpers. The
    // review disjunction is not expressible as a `find()` `where` without
    // either an OR'd condition array (which would multiply the other
    // predicates) or a second spelling of the gate, and a second spelling is
    // the one thing `FORUM_THREAD_VISIBLE_SQL` exists to prevent.
    const qb = this.threads
      .createQueryBuilder('t')
      .where('t.community_id = :communityId', { communityId });
    // Withdrawn threads stay out of the community pulse too (PRD-160); this
    // lane has no viewer and so no staff view to preserve, which is also why
    // both helpers are passed `false`.
    this.excludeDeletedThreads(qb, false);
    this.applyPublishedThreadGate(qb, false);
    const rows = await qb
      .orderBy('t.created_at', 'DESC')
      .addOrderBy('t.id', 'DESC')
      .take(limit)
      .getMany();
    if (!rows.length) return [];
    return this.toThreadResponses(rows, '', false);
  }

  /**
   * GET /forum/funding/lookup: the newest open call already posted with the
   * same link, for the composer's "already posted" prompt.
   *
   * VISIBLE MEANS THE BROWSE LIST'S GATE, applied through the same helpers
   * `list` uses (blocks and mutes, community access, withdrawn, scheduled or
   * held), so the lookup can never name a call the list would hide. The link
   * is normalised with `normalizeFundingLink`, so `www.`, case, tracking
   * parameters and a trailing slash all find the same call. Answers null for a
   * link that is not https or that matches nothing; the controller turns that
   * into 204.
   */
  async findOpenCallByLink(
    viewerId: string,
    link: string,
  ): Promise<FundingLookupResult | null> {
    const normalized = normalizeFundingLink(link);
    if (!normalized) return null;
    const qb = this.threads
      .createQueryBuilder('t')
      .innerJoin(
        ForumThreadFunding,
        'funding',
        '"funding"."thread_id" = "t"."id"',
      )
      .where('"t"."kind" = :fundingKind', { fundingKind: 'call' })
      .andWhere('"funding"."link_key" = :fundingLinkKey', {
        fundingLinkKey: normalized.linkKey,
      });
    this.blockFilter.excludeHidden(
      qb,
      viewerId,
      THREAD_AUTHOR_FILTER_COLUMN_SQL,
    );
    this.applyCommunityAccessFilter(qb, viewerId);
    this.excludeDeletedThreads(qb, false);
    this.applyPublishedThreadGate(qb, false);
    // The open view leaves out a call whose OP a moderator took down, so the
    // lookup never names one either.
    qb.andWhere(forumOpNotTakenDownSql('"t"'));
    qb.andWhere(OPEN_CALL_STATE_SQL, openCallStateParameters(new Date()));
    const thread = await qb
      .orderBy('"t"."created_at"', 'DESC')
      .addOrderBy('"t"."id"', 'DESC')
      .limit(1)
      .getOne();
    if (!thread) return null;
    const fundingByThread = await this.funding.rowsByThread([thread.id]);
    const deadline = fundingByThread.get(thread.id)?.deadline ?? null;
    return {
      slug: thread.slug,
      title: thread.title,
      deadline: deadline ? deadline.toISOString() : null,
    };
  }

  // --- internals ---

  /**
   * The `open`, `closing` and `asks` funding views: one page of at most
   * `FUNDING_VIEW_MAX_ROWS`, ordered by the funding row, with no cursor. The
   * builder arrives with every read gate `list` applies already folded on.
   *
   * `asks` repeats the approval test explicitly because a moderator's builder
   * skips the published gate, and a pending fundraiser must never sit in the
   * live list even for staff. It repeats the withdrawn test for the same
   * reason (a moderator's builder keeps withdrawn threads). An ask whose
   * author erased their account has nobody accountable behind its link, so
   * it is left out too. The running test mirrors `deriveAskState`: an ask
   * with no `ends_at` runs for 90 days from its approval, and one approved
   * with no date recorded yet counts as running.
   */
  private async pageFundingView(
    qb: SelectQueryBuilder<ForumThread>,
    view: 'open' | 'closing' | 'asks',
    filter: FundingListFilter,
    viewerId: string,
    viewerIsModerator: boolean,
  ): Promise<CursorPage<ForumThreadResponse>> {
    const now = new Date();
    qb.innerJoin(
      ForumThreadFunding,
      'funding',
      '"funding"."thread_id" = "t"."id"',
    );
    // A call or an ask whose opening post a moderator hid or removed carries
    // no link on its card (`toForumThreadResponse` blanks it), so it has no
    // place in a list of live calls or fundraisers either, staff included.
    qb.andWhere(forumOpNotTakenDownSql('"t"'));
    if (view === 'asks') {
      qb.andWhere('"t"."kind" = :fundingKind', { fundingKind: 'ask' })
        .andWhere('"t"."review_state" = :approvedReview', {
          approvedReview: REVIEW_STATE_APPROVED,
        })
        .andWhere('"t"."author_id" IS NOT NULL')
        .andWhere('"t"."deleted_at" IS NULL')
        .andWhere('"funding"."ended_at" IS NULL')
        .andWhere(
          '("funding"."ends_at" >= :fundingNow OR ("funding"."ends_at" IS NULL AND ("funding"."approved_at" IS NULL OR "funding"."approved_at" >= :askAutoEndAfter)))',
          {
            fundingNow: now,
            askAutoEndAfter: new Date(now.getTime() - ASK_AUTO_END_MS),
          },
        )
        // An ask approved with no date recorded sorts after the dated ones.
        .orderBy('"funding"."approved_at"', 'DESC', 'NULLS LAST')
        .addOrderBy('"t"."id"', 'DESC');
    } else {
      qb.andWhere('"t"."kind" = :fundingKind', { fundingKind: 'call' });
      if (view === 'open') {
        qb.andWhere(OPEN_CALL_STATE_SQL, openCallStateParameters(now))
          .orderBy('"funding"."deadline"', 'ASC', 'NULLS LAST')
          .addOrderBy('"t"."created_at"', 'DESC')
          .addOrderBy('"t"."id"', 'DESC');
      } else {
        qb.andWhere(
          '"funding"."deadline" >= :fundingNow AND "funding"."deadline" <= :closingUntil',
          {
            fundingNow: now,
            closingUntil: new Date(now.getTime() + CALL_CLOSING_WINDOW_MS),
          },
        )
          .orderBy('"funding"."deadline"', 'ASC')
          .addOrderBy('"t"."id"', 'DESC');
      }
      if (filter.eligibility?.length) {
        qb.andWhere(
          '"funding"."eligibility" && CAST(:fundingEligibility AS text[])',
          { fundingEligibility: filter.eligibility },
        );
      }
      if (filter.scope) {
        qb.andWhere('"funding"."scope" = :fundingScope', {
          fundingScope: filter.scope,
        });
      }
    }
    const rows = await qb.limit(FUNDING_VIEW_MAX_ROWS + 1).getMany();
    const hasMore = rows.length > FUNDING_VIEW_MAX_ROWS;
    const pageRows = hasMore ? rows.slice(0, FUNDING_VIEW_MAX_ROWS) : rows;
    return {
      data: await this.toThreadResponses(pageRows, viewerId, viewerIsModerator),
      pageInfo: { nextCursor: null, hasMore },
    };
  }

  /**
   * Resolves `coAuthorHandle` to a user id, or null when no co-author was
   * named.
   *
   * A HANDLE THAT RESOLVES TO NOBODY IS A 400, not a silently dropped field.
   * The whole point of the credit is that a guide two people wrote carries both
   * names, so publishing it with one name and no warning is the one outcome the
   * author would not have chosen. `MemberLookup.userIdsForSlugs` only matches
   * ACTIVE members, so a suspended or deleted account reads as "no such member"
   * here, which is the honest answer at the moment of writing.
   *
   * The CALLER'S OWN handle is a 400 too: `author_id` already credits them, and
   * a self-co-author would render the same name twice on the card and count
   * them twice in anything that later reads the pair.
   */
  /**
   * Validates and normalizes the optional poll before the create transaction
   * opens: the labels are trimmed and proven distinct
   * (`resolvePollLabels`), and `closesAt` is parsed and held to the SAME
   * window `publishAt`/`closesAt` are held to — strictly in the future and at
   * most a year out, through the one `parseScheduledInstant` the thread's own
   * dates use, so a poll cannot be scheduled by rules the thread is not.
   *
   * A poll that closes before its thread is even published is a 400 rather
   * than a poll nobody can ever answer, reusing `assertClosesAfterPublish`.
   * Its message names `closesAt`, which is the right word here too: the field
   * is `poll.closesAt` and it is the value the author needs to change.
   */
  private resolvePoll(
    poll: CreateThreadPollDto | undefined,
    publishedAt: Date,
  ): ResolvedPollInput | null {
    if (!poll) return null;
    // Capped a year from publication, as the thread's own `closesAt` is
    // (ENG-423).
    const closesAt = this.parseScheduledInstant(
      poll.closesAt,
      'poll.closesAt',
      publishedAt,
    );
    this.assertClosesAfterPublish(publishedAt, closesAt);
    return {
      labels: resolvePollLabels(poll),
      allowMultiple: !!poll.allowMultiple,
      closesAt,
    };
  }

  private async resolveCoAuthorId(
    handle: string | undefined,
    authorId: string,
    readGate: { communityId: string | null; crossPosted: boolean },
  ): Promise<string | null> {
    const normalized = handle?.trim();
    if (!normalized) return null;
    const coAuthorId = await new MemberLookup(this.profiles).userIdForSlug(
      normalized,
    );
    if (!coAuthorId) {
      throw new BadRequestException(
        'No member with that handle to credit as co-author',
      );
    }
    // A block in either direction reads exactly like an unknown handle
    // (PRD-408): crediting somebody who blocked you would put your thread on
    // their name, and a distinct message would let the author probe who has
    // blocked them.
    if (await this.blockFilter.isBlockedEitherWay(authorId, coAuthorId)) {
      throw new BadRequestException(
        'No member with that handle to credit as co-author',
      );
    }
    if (coAuthorId === authorId) {
      throw new BadRequestException(
        'You are already credited on this thread, so you cannot be its co-author',
      );
    }
    // A co-author who could not open the thread (a gated community or space
    // they are off the roster of) would carry their name on it with no way to
    // see it or take it off, and the credit notice holds itself to the same
    // readers. The gate is `assertVisibleOr404`'s own community check,
    // cross-posting included. It reads like an unknown handle for the same
    // reason a block does: a distinct message would let the author probe who
    // is on which roster.
    if (
      readGate.communityId !== null &&
      (await this.isCommunityThreadHiddenFrom(
        {
          communityId: readGate.communityId,
          crossPosted: readGate.crossPosted,
        },
        coAuthorId,
      ))
    ) {
      throw new BadRequestException(
        'No member with that handle to credit as co-author',
      );
    }
    return coAuthorId;
  }

  /**
   * Parses a `publishAt`/`closesAt` ISO-8601 string and holds it to the one
   * window both share: strictly in the future, at most `MAX_SCHEDULE_AHEAD_MS`
   * out. Returns null when the field was omitted.
   *
   * The window lives here rather than on the DTO because a class-validator
   * decorator is evaluated against a clock it cannot see at decoration time;
   * `EventsService.assertScheduleValid` is the precedent and this follows it,
   * including the shape of the messages. The DTO still owns the FORMAT
   * (`@IsISO8601()`), so the `Number.isNaN` branch below only fires for a
   * caller that reached the service another way.
   *
   * `windowStart` (ENG-423) moves the one-year cap for a deadline: a
   * `closesAt` is capped a year after the thread PUBLISHES, so a thread
   * scheduled months ahead keeps its full year open. "In the future" is still
   * measured from now either way, since a deadline already in the past is
   * wrong whenever the thread opens.
   */
  private parseScheduledInstant(
    value: string | undefined,
    field: string,
    windowStart?: Date,
  ): Date | null {
    if (value === undefined) return null;
    const at = new Date(value);
    if (Number.isNaN(at.getTime())) {
      throw new BadRequestException(`${field} must be an ISO-8601 timestamp`);
    }
    const now = Date.now();
    if (at.getTime() <= now) {
      throw new BadRequestException(`${field} must be in the future`);
    }
    const capStart = windowStart ? windowStart.getTime() : now;
    if (at.getTime() - capStart > MAX_SCHEDULE_AHEAD_MS) {
      throw new BadRequestException(
        windowStart
          ? `${field} must be at most a year after the thread is published`
          : `${field} must be at most a year from now`,
      );
    }
    return at;
  }

  /**
   * The thread's byline, both halves, in ONE profile query.
   *
   * Every single-thread echo used to resolve `[thread.authorId]` inline. A
   * co-author would have turned each of those into either a second lookup or a
   * second inline id list to keep in step, so they all go through here instead:
   * one `MemberLookup` call, one place where a byline is assembled, and no echo
   * that can quietly forget the co-author. The batched page mapper
   * (`toThreadResponses`) does the same job across a whole page.
   *
   * PRD-408: the co-author half is dropped for a viewer who has a block with
   * that co-author, in either direction, the same severance every forum read
   * applies to authors. The block read runs beside the profile read and only
   * when the thread has a co-author, so an ordinary thread costs nothing more.
   */
  private async bylineRefs(
    thread: ForumThread,
    viewerId: string,
  ): Promise<{ author: MemberRef | null; coAuthor: MemberRef | null }> {
    // A null author (erased, ENG-494) resolves to no ref, so the response
    // mapper renders `UNKNOWN_AUTHOR`.
    const ids = [thread.authorId, thread.coAuthorId].filter(
      (userId): userId is string => userId !== null,
    );
    const [refs, blockedCoAuthorIds] = await Promise.all([
      new MemberLookup(this.profiles).byUserIds(ids),
      // An empty viewer (a caller with nobody signed in) has no blocks.
      thread.coAuthorId && viewerId
        ? this.blockFilter.blockedUserIds(viewerId, [thread.coAuthorId])
        : Promise.resolve(new Set<string>()),
    ]);
    return {
      author: thread.authorId ? (refs.get(thread.authorId) ?? null) : null,
      coAuthor:
        thread.coAuthorId && !blockedCoAuthorIds.has(thread.coAuthorId)
          ? (refs.get(thread.coAuthorId) ?? null)
          : null,
    };
  }

  private async createWithUniqueSlug(
    authorId: string,
    input: CreateThreadInput,
    communityId: string | null,
    resolved: ResolvedThreadFields,
    // Both already validated and normalized by `create` (see `resolvePoll` and
    // `normalizePostPhotos`), so nothing in here has to decide what is
    // trustworthy — it only writes.
    resolvedPoll: ResolvedPollInput | null,
    photos: PostPhotoInput[],
  ): Promise<{
    thread: ForumThread;
    opPost: ForumPost;
    fundingRow: ForumThreadFunding | null;
  }> {
    for (let attempt = 1; attempt <= MAX_SLUG_ATTEMPTS; attempt++) {
      const slug = await allocateUniqueSlug(
        slugify(input.title, 'thread'),
        (s) => this.threads.exists({ where: { slug: s } }),
      );

      try {
        return await this.dataSource.transaction(async (manager) => {
          const threadsRepo = manager.getRepository(ForumThread);
          const postsRepo = manager.getRepository(ForumPost);

          const now = new Date();
          const thread = await threadsRepo.save(
            threadsRepo.create({
              slug,
              title: input.title,
              authorId,
              category: input.category,
              isPinned: false,
              isLocked: false,
              isOfficial: resolved.isOfficial,
              // Normalized, then the server-owned `open-call` tag applied:
              // first on a call, stripped from every other kind.
              tags: storedThreadTags(input.kind ?? null, input.tags),
              communityId,
              // The composer's ten fields. The four that pass straight through
              // are normalized here (or explicitly NULLed) rather than left to
              // a column default, because a create that names every column is
              // what makes the insert readable next to the entity.
              kind: input.kind ?? null,
              contentWarnings: normalizeContentWarnings(input.contentWarnings),
              neighbourhood: input.neighbourhood?.trim() || null,
              language: input.language ?? null,
              // The seven `create` already decided (coerced flags, a resolved
              // co-author id, parsed dates, the review state, the fan-out mark)
              // — see `ResolvedThreadFields`.
              isAnonymous: resolved.isAnonymous,
              coAuthorId: resolved.coAuthorId,
              publishedAt: resolved.publishedAt,
              reviewState: resolved.reviewState,
              // The create fan-out mark. A visible thread is inserted already
              // marked, which is what makes the INSERT its own claim: no other
              // request can race for a row that does not exist yet. A scheduled
              // or pending thread is inserted NULL, owing its announcement.
              fannedOutAt: resolved.fannedOutAt,
              crossPosted: resolved.crossPosted,
              closesAt: resolved.closesAt,
              // Explicit 0 (not just the DB default) so the create echo returns
              // a number even before a reload — the OP starts with no votes.
              opVoteCount: 0,
              replyCount: 0,
              lastActivityAt: now,
            }),
          );

          const opPost = await postsRepo.save(
            postsRepo.create({
              threadId: thread.id,
              authorId,
              body: input.body,
              image: input.image ?? null,
              voteCount: 0,
              // Mark this as the thread's opening post: lets the list page
              // batch-load every OP in one `WHERE is_op AND thread_id IN (...)`
              // query and lets `ForumPostsService.vote` mirror the OP's count
              // onto `forum_thread.op_vote_count`.
              isOp: true,
            }),
          );

          // INSIDE the same transaction as the thread and its OP, which is the
          // whole point: a thread that committed while its poll's options did
          // not would render as a question with nothing to pick, and the
          // `UNIQUE (thread_id)` on `forum_poll` means a retry could not simply
          // add them afterwards. The photos ride along for the same reason —
          // an OP that commits without the gallery its author attached is a
          // post they have to edit to repair.
          if (resolvedPoll) {
            await insertThreadPoll(manager, thread.id, resolvedPoll);
          }
          await insertPostPhotos(manager, opPost.id, photos);
          // The funding row commits with its thread for the reason the poll
          // does: a call without its details would render as a bare thread.
          const fundingRow = resolved.funding
            ? await this.funding.insertForThread(
                manager,
                thread.id,
                resolved.funding,
                now,
              )
            : null;

          // One live or pending fundraiser per member, checked inside this
          // transaction under a per-member lock, after the insert above wrote
          // the new ask as pending (see `ForumFundingService.assertAskLimit`,
          // which relies on this transaction keeping the default READ
          // COMMITTED isolation).
          if (resolved.funding?.kind === 'ask') {
            await this.funding.assertAskLimit(
              manager,
              authorId,
              thread.id,
              now,
            );
          }

          return { thread, opPost, fundingRow };
        });
      } catch (err) {
        if (isUniqueViolation(err) && attempt < MAX_SLUG_ATTEMPTS) {
          continue; // lost the slug race — regenerate and retry
        }
        throw err;
      }
    }
    // Unreachable: the loop either returns a saved thread or rethrows.
    throw new ConflictException('Could not allocate a unique thread slug');
  }

  // Takes withdrawn threads out of a browse/count/search query (PRD-160).
  // Platform staff keep seeing them, so a report filed against a thread its
  // author then deleted is still reviewable and the moderation queue does not
  // fill with rows that lead nowhere. Expressed as a filter on the query rather
  // than a post-fetch drop for the same reason the block filter is: filtering
  // after a fixed-size fetch under-fills the page.
  private excludeDeletedThreads(
    qb: SelectQueryBuilder<ForumThread>,
    viewerIsModerator: boolean,
  ): void {
    if (viewerIsModerator) return;
    qb.andWhere('t.deleted_at IS NULL');
  }

  /**
   * Takes threads scheduled for later, and threads waiting on a review, out of
   * a browse/count/search query. The predicate itself is
   * `FORUM_THREAD_VISIBLE_SQL`; read its docstring for why its text is frozen.
   *
   * A BRANCH, NOT AN `OR author_id = :viewerId` ARM — this is the load-bearing
   * choice here, so it is worth spelling out.
   *
   * Both hot sorts (`top`, `unanswered`) seek through partial indexes whose
   * predicates carry the review disjunction. A query predicate only matches a
   * partial index if it IMPLIES that index's predicate, and
   * `(gate OR author_id = :viewer)` implies nothing: the moment the arm is
   * added, the planner's best remaining option is a BitmapOr of the partial
   * index and `IDX_forum_thread_author_id`, and a bitmap scan returns rows
   * unordered — which is the keyset seek gone, for EVERY viewer, to serve the
   * handful who happen to have a scheduled thread. The common case here is a
   * non-moderator browsing the list, and it stays on the index by carrying the
   * gate as a plain conjunct.
   *
   * So the two bypasses are applied where each costs nothing. A MODERATOR skips
   * the predicate entirely (this branch, mirroring `excludeDeletedThreads`
   * exactly). An AUTHOR's own rows are let through by `assertVisibleOr404`, the
   * single-row gate behind `loadOr404`/`loadByIdOr404`, where there is no
   * ORDER BY and therefore no seek to lose: their scheduled thread is reachable
   * by its link, by every write path they own, and by the echo each of those
   * returns. What it is not is a row in the browse list, which is the correct
   * reading anyway — a thread scheduled for Friday is, by its author's own
   * instruction, not part of what the forum is showing today.
   */
  private applyPublishedThreadGate(
    qb: SelectQueryBuilder<ForumThread>,
    viewerIsModerator: boolean,
  ): void {
    if (viewerIsModerator) return;
    // ONE `andWhere`, one frozen string: split across two calls, the arms stop
    // matching the partial index predicate.
    qb.andWhere(FORUM_THREAD_VISIBLE_SQL);
    // ENG-765: a scheduled thread its community's archive holds stays off the
    // list too. Its own conjunct, after the frozen one, so the review arms
    // above keep matching the partial indexes.
    qb.andWhere(forumThreadNotHeldByArchiveSql('t'));
  }

  // Folds the text (`q`) and tag (`:tag = ANY(t.tags)`) filters onto a query
  // builder. Shared by `list()` + `counts()` so both narrow the visible set
  // identically — that shared narrowing is the whole point of the helper, since
  // a category badge counting threads the list will not draw is worse than no
  // badge. Both filters are no-ops when their term is empty.
  //
  // `q` matches the thread TITLE OR THE BODY OF ANY VISIBLE POST in the thread
  // (C9/PRD-164). It used to be `title ILIKE` alone, which meant the forum's own
  // search box could not find a question that was answered in a reply: someone
  // searching "HRT clinic Lisbon" got nothing, while the global search bar (a
  // different code path, `ForumPostsService.searchByText`) found the reply that
  // said exactly that. The forum's own box has to be at least as good as the
  // one in the header.
  //
  // The two boxes also apply the SAME community gate now: this one is narrowed
  // by `applyCommunityAccessFilter` below, and `searchByText` builds the same
  // "the community is `public`, OR the viewer is on its roster" predicate over
  // reply bodies. Neither box can surface a thread the other hides, in either
  // direction: being "as good as the header" is about finding answers, never
  // about admitting a community that refused the viewer.
  //
  // Written as a correlated EXISTS rather than a join so it stacks cleanly onto
  // the keyset ORDER BY without multiplying thread rows per matching reply
  // (mirroring `applyCommunityAccessFilter`).
  //
  // Both branches are accent-folded on both sides (the same `foldedHaystack`
  // vocabulary as `searchByText`), so "saude" finds a thread titled "Saúde".
  // The title haystack is the exact expression
  // `IDX_forum_thread_search_folded_trgm` is built on. The reply-body branch
  // is folded too, so `IDX_forum_post_body_trgm` (raw `body`, see
  // `AddForumThreadTopKeysetAndReplySearch`) no longer serves it; the EXISTS
  // is still narrowed to one thread's posts by `thread_id`.
  private applyTextAndTagFilters(
    qb: SelectQueryBuilder<ForumThread>,
    q: string | undefined,
    tag: string | undefined,
  ): void {
    const term = q?.trim();
    if (term) {
      // `escapeLikeTerm` neutralizes `%`/`_` so they match literally. One bound
      // parameter feeds both branches.
      const foldedPattern = foldedSearchTerm('forumSearchPattern');
      qb.andWhere(
        `(
          ${foldedHaystack('t', FORUM_THREAD_SEARCH_COLUMNS)} LIKE ${foldedPattern} ESCAPE '\\'
          OR EXISTS (
            SELECT 1 FROM "forum_post" "__search_post"
            WHERE "__search_post"."thread_id" = t.id
              AND "__search_post"."deleted_at" IS NULL
              AND ${foldedHaystack('__search_post', FORUM_POST_SEARCH_COLUMNS)} LIKE ${foldedPattern} ESCAPE '\\'
              AND NOT EXISTS (
                SELECT 1 FROM "content_moderation" "__search_post_moderation"
                WHERE "__search_post_moderation"."subject_type" IN (:...forumSearchSubjectTypes)
                  AND "__search_post_moderation"."subject_id" = "__search_post"."id"::text
                  AND (
                    "__search_post_moderation"."hidden_at" IS NOT NULL
                    OR "__search_post_moderation"."removed_at" IS NOT NULL
                  )
              )
          )
        )`,
        {
          forumSearchPattern: `%${escapeLikeTerm(term)}%`,
          // A tombstoned post keeps its body only so it can be restored, and a
          // post a moderator hid or removed is text that was deliberately taken
          // down. Either one matching would make this filter an oracle: type a
          // phrase, see whether a thread comes back, learn what the removed post
          // said. `ForumPostsService.searchByText` excludes both for exactly
          // this reason and this stays in step with it.
          forumSearchSubjectTypes: OP_MODERATION_SUBJECT_TYPES,
        },
      );
    }
    const normalizedTag = tag ? normalizeTag(tag) : '';
    if (normalizedTag) {
      qb.andWhere(':tag = ANY(t.tags)', { tag: normalizedTag });
    }
  }

  // Narrows a thread list/count query to the threads a given viewer may see by
  // community access tier: a thread scoped to a community stays in the result
  // set only when that community is `public`, or when the viewer is on its
  // roster. Every other tier (`request`, `invite`, `private`) closes its
  // content to anyone off that roster, which is what the community gate
  // promises: the same set `CommunityPostsService.assertViewable` admits for a
  // community's own board, and the same set the `community_post` feed branch
  // admits. Threads with a null `community_id` (flat/global) belong to no
  // roster, so no gate applies to them and they stay visible to everyone.
  //
  // The tier test asks "is `public`" rather than "is not one of the closed
  // tiers", for the reason `isGatedTier` (`src/communities/community-gate.ts`)
  // is written the same way: a tier added later stays closed until somebody
  // deliberately opens it.
  //
  // Expressed as correlated EXISTS subqueries (not a join) so it stacks
  // cleanly onto `cursorPaginate`'s keyset ORDER BY, mirroring
  // `FeedService.fetchCandidates`. Shared by `list`/`counts`/`listPinned`/
  // `searchByText` so every browse/search surface hides the same threads.
  //
  // `AND "com"."parent_id" IS NULL` on the public-tier arm: a space never
  // opens this arm on its own tier alone, even a public one. A space's
  // threads reach a browse list only through the viewer's standing in it:
  // their own roster row, which counts only while they still hold the parent
  // row (`ownRosterRowCountsSql`), or staff standing in the parent, which
  // gives full mod powers in every space with no space roster row
  // (`parentStaffOfSpaceSql`). The general feed's `forum_thread` branch
  // (`FeedService.fetchCandidates`) builds this same tier gate arm for arm,
  // parent staff included, and its `community_post` branch carries every
  // arm except the cross-post one, which posts do not have (ENG-758).
  //
  // `OR t.cross_posted = true` (PRD-407): cross-posting is the author's
  // deliberate choice to show a community thread in the town square too, so a
  // cross-posted thread is readable by every member whatever its community's
  // tier. Writing into it stays a roster action (`assertCanReplyInThread`).
  private applyCommunityAccessFilter(
    qb: SelectQueryBuilder<ForumThread>,
    viewerId: string,
  ): void {
    qb.andWhere(
      `(
        t.community_id IS NULL
        OR t.cross_posted = true
        OR EXISTS (
          SELECT 1 FROM "communities" "com"
          WHERE "com"."id" = t.community_id
            AND "com"."access_tier" = :publicTier
            AND "com"."parent_id" IS NULL
        )
        OR EXISTS (
          SELECT 1 FROM "community_members" "mem"
          WHERE "mem"."community_id" = t.community_id
            AND "mem"."user_id" = :viewerId
            AND ${ownRosterRowCountsSql('t.community_id', 'viewerId')}
        )
        OR ${parentStaffOfSpaceSql('t.community_id', 'viewerId')}
      )`,
      { publicTier: AccessTier.Public, viewerId },
    );
    // SEC-166 / ENG-745: the community's own takedown, archive and parent
    // closures, ANDed on as a second predicate because cross-posting opens
    // the tier gate above and nothing else. A thread whose community row is
    // gone fails closed here. See `forumThreadCommunityOpenSql`.
    qb.andWhere(
      `(
        t.community_id IS NULL
        OR ${forumThreadCommunityOpenSql('t', 'viewerId')}
      )`,
      { viewerId },
    );
  }

  // Single-thread counterpart to `applyCommunityAccessFilter`, used by
  // `assertVisibleOr404` and the co-author check: true when the viewer must
  // not see a thread of this community. It applies the community's own rule
  // in the order `CommunityPostsService.assertViewable` draws it, through the
  // same shared helper (`assertCommunityInteriorReadable`):
  //
  // 1. The community row is gone (ENG-745). `forum_thread.community_id` has
  //    no foreign key, so a row removed by hand must hide its threads.
  // 2. A moderator takedown (hidden or removed) hides it from everyone but
  //    the community's own staff (SEC-166).
  // 3. An archive hides it from everyone with no effective role, while the
  //    roster keeps reading (SEC-166, PRD-143).
  // 4. A space whose parent is gone, archived or taken down hides from
  //    everyone with no effective role in the space.
  // 5. THE TIER GATE: every tier but `public` hides from a viewer with no
  //    effective role, the condition `CommunityPostsService.assertViewable`
  //    refuses on. Skipped for a cross-posted thread (PRD-407), which its
  //    author showed to the whole forum. A tier added later hides until
  //    somebody deliberately opens it (`isGatedTier`).
  //
  // The effective role is `CommunityMembershipService.effectiveRole`: a space
  // roster row counts only while the parent row is still held, and parent
  // owners, co-owners and mods read every space with no space roster row. So
  // a thread opens to exactly the readers the community's page and posts
  // open to.
  //
  // Reads the `communities` entity via the thread repo's shared entity
  // manager, so `ForumModule` needs no extra `Community` repository
  // registration.
  private async isCommunityThreadHiddenFrom(
    readGate: { communityId: string; crossPosted: boolean },
    viewerId: string,
  ): Promise<boolean> {
    const community = await this.threads.manager.findOne(Community, {
      where: { id: readGate.communityId },
      select: {
        id: true,
        slug: true,
        parentId: true,
        archivedAt: true,
        accessTier: true,
      },
    });
    if (!community) return true;
    const viewerRole = await this.membership.effectiveRole(community, viewerId);
    try {
      await assertCommunityInteriorReadable({
        community,
        viewerRole,
        communities: this.threads.manager.getRepository(Community),
        contentModeration: this.contentModeration,
      });
    } catch (error) {
      if (error instanceof NotFoundException) return true;
      throw error;
    }
    if (readGate.crossPosted) return false;
    return isGatedTier(community.accessTier) && viewerRole === null;
  }

  // Maps a `sort` to its `cursorPaginate` keyset. `active` swaps the leading
  // column (DESC, `id` tie-break); `new`/`unanswered` return undefined so the
  // default `(createdAt, id)` keyset is used. `top` never reaches here: it has
  // three sort columns and a recency window, so `list` routes it to
  // `paginateTop` instead. Column exprs + their backing DESC indexes are
  // documented on the `ForumThread` entity.
  //
  // AN OMITTED SORT MEANS `active`. The server used to default to `new` while
  // the frontend defaulted to `top`, so an unparameterised call answered a
  // question nobody had asked. `active` is the sensible answer to "just show me
  // the forum" and it is what the frontend now sends too (PRD-161).
  //
  // `last_activity_at` is a MUTABLE sort key (a reply changes a thread's
  // position mid-scroll), so the keyset can skip or repeat a thread across page
  // boundaries as it moves. That trade-off is intentional and accepted for
  // infinite scroll — the alternative (a stable snapshot cursor) is not worth
  // the complexity here.
  private keysetForSort(
    sort: ThreadSort | undefined,
  ): CursorKeyset<ForumThread> | undefined {
    if (sort === 'active' || sort === undefined) {
      return {
        columnExpr: '"t"."last_activity_at"',
        direction: 'DESC',
        kind: 'date',
        getValue: (row) => row.lastActivityAt,
      };
    }
    return undefined;
  }

  /**
   * How many replies have landed in each thread since the viewer last opened it
   * (C7/PRD-170). One query for the whole page, never a probe per row.
   *
   * A thread is absent from the returned map whenever there is nothing to
   * count against: no viewer, no subscription row, or a row whose
   * `last_read_at` is still NULL because the member has never opened the
   * thread. `toForumThreadResponse` renders that absence as `null`, which is a
   * different statement from `0` ("opened, nothing new since") and is why the
   * two cases are kept apart all the way to the client.
   *
   * LEFT JOIN, not an inner one, for exactly that distinction: a thread the
   * member HAS opened and where nothing has landed since must come back as `0`,
   * and an inner join would drop it and make it indistinguishable from a thread
   * they have never opened. Which is why the reply predicates live in the ON
   * clause rather than the WHERE: in a WHERE they would turn the outer join
   * back into an inner one.
   *
   * WHAT IS COUNTED. Replies only (`is_op = false`), still standing
   * (`deleted_at IS NULL`), written by somebody else, and by somebody the
   * viewer has not blocked or muted. Each exclusion is there so the badge
   * cannot promise a reply the thread page will not draw: the member's own
   * replies are not news to them, a withdrawn reply is a tombstone, and a muted
   * author's replies are filtered out of `listPosts` too. A badge that says
   * "2 new" and opens onto nothing is worse than no badge.
   *
   * Moderator-hidden replies are deliberately NOT excluded here. That would
   * mean a correlated lookup into `content_moderation` for every reply in the
   * window on every list page, to correct a count by the handful of posts under
   * an active takedown; the overcount is bounded, rare, and self-healing the
   * moment the member opens the thread.
   *
   * Capped at `UNREAD_REPLY_COUNT_CAP` in SQL rather than in the mapper so the
   * cap is part of the one number that crosses the wire.
   */
  private async unreadReplyCountsByThread(
    threadIds: string[],
    viewerId: string,
  ): Promise<Map<string, number>> {
    if (!viewerId || !threadIds.length) return new Map();
    const rows = await this.threads.manager.query<
      Array<{ thread_id: string; unread_count: string }>
    >(
      `SELECT "watermark"."thread_id" AS "thread_id",
              LEAST(COUNT("p"."id"), $3::int) AS "unread_count"
         FROM "forum_thread_subscription" "watermark"
         LEFT JOIN "forum_post" "p"
           ON "p"."thread_id" = "watermark"."thread_id"
          AND "p"."created_at" > "watermark"."last_read_at"
          AND "p"."deleted_at" IS NULL
          AND "p"."is_op" = false
          AND "p"."author_id" <> $1
          AND NOT EXISTS (
                SELECT 1 FROM "blocks" "__unread_block"
                 WHERE ("__unread_block"."blocker_id" = $1 AND "__unread_block"."blocked_id" = ${POST_AUTHOR_FILTER_COLUMN_SQL})
                    OR ("__unread_block"."blocked_id" = $1 AND "__unread_block"."blocker_id" = ${POST_AUTHOR_FILTER_COLUMN_SQL})
              )
          AND NOT EXISTS (
                SELECT 1 FROM "mutes" "__unread_mute"
                 WHERE "__unread_mute"."muter_id" = $1
                   AND "__unread_mute"."muted_id" = ${POST_AUTHOR_FILTER_COLUMN_SQL}
              )
        WHERE "watermark"."user_id" = $1
          AND "watermark"."last_read_at" IS NOT NULL
          AND "watermark"."thread_id" = ANY($2::uuid[])
        GROUP BY "watermark"."thread_id"`,
      [viewerId, threadIds, UNREAD_REPLY_COUNT_CAP],
    );
    return new Map(
      rows.map((row) => [row.thread_id, Number(row.unread_count)]),
    );
  }

  // Resolves a single thread's OP post, the viewer's vote on it, the OP's
  // moderation state, the OP's photos and the thread's poll, for the
  // single-thread echoes (getBySlug/lock/delete) that don't run through the
  // batched `toThreadResponses`. A handful of point lookups run in parallel;
  // `null`/0/visible/empty when the OP is missing. The caller derives
  // `opPostId`, the OP card flags, `excerpt`, `opPhotos` and `poll` from what
  // comes back.
  //
  // The poll is resolved through `pollViewsByThread` with a ONE-ELEMENT id
  // list rather than a second, single-row query of its own. That costs
  // identically (every `IN` degenerates to an equality on one id) and buys the
  // thing that matters: the page mapper and every single-thread echo build a
  // poll view through exactly one function, so the results-visibility rule
  // cannot hold on the list and leak on the detail page.
  private async resolveOp(
    threadId: string,
    viewerId: string,
    viewerIsModerator: boolean,
  ): Promise<{
    opPost: ForumPost | null;
    myVote: number;
    moderation: ContentModerationState;
    opPhotos: ForumPostPhoto[];
    poll: ForumPollView | null;
    fundingRow: ForumThreadFunding | null;
  }> {
    const [op, polls, fundingByThread] = await Promise.all([
      this.posts.findOne({ where: { threadId, isOp: true } }),
      pollViewsByThread(
        this.threads.manager,
        [threadId],
        viewerId,
        viewerIsModerator,
      ),
      // Same one-element batch as the poll, so the list and every
      // single-thread echo build a funding view through one function.
      this.funding.rowsByThread([threadId]),
    ]);
    const poll = polls.get(threadId) ?? null;
    const fundingRow = fundingByThread.get(threadId) ?? null;
    if (!op) {
      return {
        opPost: null,
        myVote: 0,
        moderation: OP_NOT_MODERATED,
        opPhotos: [],
        poll,
        fundingRow,
      };
    }
    const [vote, moderationStates, photosByPost] = await Promise.all([
      this.votes.findOne({ where: { postId: op.id, userId: viewerId } }),
      // PRD-167 — the card now quotes the OP body, so it has to know whether a
      // moderator took that body down before it does.
      this.contentModeration.statesForAnyType(OP_MODERATION_SUBJECT_TYPES, [
        op.id,
      ]),
      photoRowsByPost(this.threads.manager, [op.id]),
    ]);
    return {
      opPost: op,
      myVote: vote?.value ?? 0,
      moderation: moderationStates.get(op.id) ?? OP_NOT_MODERATED,
      opPhotos: photosByPost.get(op.id) ?? [],
      poll,
      fundingRow,
    };
  }

  // Batched mapping for a page of threads. A fixed number of queries regardless
  // of page size (no N+1): authors, the page's OP posts
  // (`WHERE is_op AND thread_id IN (...)`), the viewer's subscriptions, the
  // viewer's votes on those OP posts (`WHERE user_id = viewer AND post_id IN
  // (opIds)`) and the OPs' moderation states, the last two in parallel.
  // `opPostId`/`myVote`/`excerpt` are threaded into each response;
  // `opVoteCount`/`tags` ride on the row.
  private async toThreadResponses(
    rows: ForumThread[],
    viewerId: string,
    viewerIsModerator: boolean,
  ): Promise<ForumThreadResponse[]> {
    if (!rows.length) return [];
    const viewer: ForumThreadViewer = {
      userId: viewerId,
      isModerator: viewerIsModerator,
    };
    // Authors AND co-authors in one id set, so a page of co-written guides
    // still costs the one profile query a page of ordinary threads does. This
    // is the batched counterpart of `bylineRefs`.
    // A null author (erased, ENG-494) contributes no id.
    const authorIds = [
      ...new Set(
        rows
          .flatMap((t) => [t.authorId, t.coAuthorId])
          .filter((userId): userId is string => userId !== null),
      ),
    ];
    const threadIds = rows.map((t) => t.id);
    // PRD-408: the page's co-authors, for ONE block read beside the profile
    // read. A co-author the viewer has a block with (either direction) is
    // left off that thread's byline; empty for a page with no co-written
    // thread, which skips the read altogether.
    const coAuthorIds = [
      ...new Set(
        rows
          .map((t) => t.coAuthorId)
          .filter((userId): userId is string => userId !== null),
      ),
    ];

    const [
      authors,
      opPosts,
      subscribedThreadIds,
      unreadByThread,
      pollByThread,
      fundingByThread,
      blockedCoAuthorIds,
      archiveStampByCommunity,
    ] = await Promise.all([
      new MemberLookup(this.profiles).byUserIds(authorIds),
      this.posts.find({ where: { isOp: true, threadId: In(threadIds) } }),
      // One `user_id = :viewer AND thread_id IN (...)` query for the whole
      // page, never a per-row existence probe.
      this.subscriptions.subscribedThreadIds(threadIds, viewerId),
      // Same rule for the unread badge (C7/PRD-170): one grouped count across
      // the page, not one per row.
      this.unreadReplyCountsByThread(threadIds, viewerId),
      // And for the polls: THREE queries for the whole page (the polls, their
      // options, the viewer's own ballots), never three per thread. See
      // `pollViewsByThread`, which the single-thread echoes call too so the
      // results-visibility rule has one implementation.
      pollViewsByThread(
        this.threads.manager,
        threadIds,
        viewerId,
        viewerIsModerator,
      ),
      // Funding & Grants: one `thread_id IN (...)` read for the page.
      this.funding.rowsByThread(threadIds),
      // `listRecentByCommunity` maps with an empty viewer, which has no
      // blocks and must not reach a uuid column as ''.
      viewerId && coAuthorIds.length
        ? this.blockFilter.blockedUserIds(viewerId, coAuthorIds)
        : Promise.resolve(new Set<string>()),
      // ENG-770: one `id IN (...)` read for the page's archived communities,
      // skipped on the page of announced threads, which is nearly every page.
      this.communityArchiveStampsOf(rows),
    ]);
    const opByThread = new Map(opPosts.map((post) => [post.threadId, post]));

    const opIds = opPosts.map((post) => post.id);
    // Both keyed on the SAME id list, so they go out together rather than one
    // after the other. `opModerationStates` is what keeps a hidden or removed
    // OP's words out of the page's excerpts (PRD-167).
    const [myVoteRows, opModerationStates, photosByPost] = opIds.length
      ? await Promise.all([
          this.votes.find({ where: { postId: In(opIds), userId: viewerId } }),
          this.contentModeration.statesForAnyType(
            OP_MODERATION_SUBJECT_TYPES,
            opIds,
          ),
          // One `post_id IN (...)` query for every OP on the page, ordered by
          // `position` in SQL — never one gallery read per thread.
          photoRowsByPost(this.threads.manager, opIds),
        ])
      : [
          [],
          new Map<string, ContentModerationState>(),
          new Map<string, ForumPostPhoto[]>(),
        ];
    const myVoteByPost = new Map(
      myVoteRows.map((row) => [row.postId, row.value]),
    );

    return rows.map((t) => {
      const op = opByThread.get(t.id) ?? null;
      return toForumThreadResponse(
        t,
        t.authorId ? (authors.get(t.authorId) ?? null) : null,
        viewer,
        op,
        op ? (myVoteByPost.get(op.id) ?? 0) : 0,
        subscribedThreadIds.has(t.id),
        op ? (opModerationStates.get(op.id) ?? OP_NOT_MODERATED) : undefined,
        // Absent from the map = no watermark for this viewer on this thread,
        // which is `null` (no unread information), never 0.
        unreadByThread.get(t.id) ?? null,
        // Resolved out of the same batch as the author above; null when the
        // thread has no co-author, when that member has no profile, and when
        // the viewer has a block with them (PRD-408).
        t.coAuthorId && !blockedCoAuthorIds.has(t.coAuthorId)
          ? (authors.get(t.coAuthorId) ?? null)
          : null,
        op ? (photosByPost.get(op.id) ?? []) : [],
        // Absent from the map = this thread carries no poll, which is nearly
        // every thread.
        pollByThread.get(t.id) ?? null,
        // Absent from the map = no funding row, which is nearly every thread.
        fundingByThread.get(t.id) ?? null,
        // ENG-770: absent from the map = a live community, no community, or a
        // thread that already announced itself, none of which the archive holds.
        t.communityId
          ? (archiveStampByCommunity.get(t.communityId) ?? null)
          : null,
      );
    });
  }
}
