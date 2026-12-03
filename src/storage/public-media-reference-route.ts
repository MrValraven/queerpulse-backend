import { isGatedTier } from '../communities/community-gate';
import { RosterRole } from '../communities/entities/community-member.entity';
import { AccessTier } from '../communities/entities/community.entity';
import { resolveEffectiveRole } from '../communities/subcommunity-rules';
import { forumThreadCommunityOpenSql } from '../forum/forum-community-closure';
import { normalizeListingShopItems } from '../listings/listing-shop-items';
import { PublicMediaReference } from './public-media-reference';

// SEC-01 / SEC-04 / SEC-42: the server-side lookups behind a public media
// reference (`public-media-reference.ts`) and behind a raw forum photo key.
// Plain SQL through any `query` runner (a repository, an entity manager or
// the data source), so neither `FilesController` nor the global
// `StorageKeyOwnershipInterceptor` has to import the forum or listings
// modules, and no module cycle appears.

/** The one method these lookups need from a TypeORM runner. */
export interface RawQueryRunner {
  query(sql: string, parameters?: unknown[]): Promise<unknown>;
}

/** What the serve route needs to decide about one forum photo. */
export interface ForumPhotoServingState {
  /** The stored key the reference names, or `null` when there is no photo
   *  at that place in the post's gallery. */
  storageKey: string | null;
  postAuthorId: string;
  /** The post author's account status (`users.status`), or `null` when the
   *  account row is gone. */
  postAuthorStatus: string | null;
  isThreadAnonymous: boolean;
  /** The thread's author, `null` once they erased their account. */
  threadAuthorId: string | null;
  /**
   * SEC-42: the post is tombstoned by its author or a moderator, hidden or
   * removed through content moderation, or its whole thread was withdrawn.
   * Every reader surface already blanks such a post's photos; the serve route
   * refuses their bytes as well, since the bytes are kept for a restore.
   */
  isWithdrawn: boolean;
  /**
   * SEC-158: the viewer the lookup was asked for may read the community the
   * post's thread was posted in, by the thread page's own community gate
   * (`isForumThreadCommunityReadable`). Always true for a thread posted in
   * no community. A lookup asked with no viewer answers for a signed-out
   * caller, so a gated thread reads false.
   */
  isCommunityReadableByViewer: boolean;
}

/**
 * SEC-158: the community a forum thread was posted in, with the roster roles
 * of the viewer a lookup was asked for (none for a signed-out caller).
 */
export interface ForumThreadCommunityAccess {
  /** `forum_thread.community_id`: `null` for a flat (global) thread. */
  communityId: string | null;
  /** The author carried the thread out to the whole forum (PRD-407). */
  isThreadCrossPosted: boolean;
  /** False when the thread names a community whose row is gone. */
  hasCommunityRow: boolean;
  /**
   * SEC-168: the community's takedown, archive and parent closures
   * (`forumThreadCommunityOpenSql`) admit the viewer. False for a thread
   * whose community row is gone.
   */
  isCommunityOpenToViewer: boolean;
  accessTier: string | null;
  isSpace: boolean;
  /** The viewer's own roster role in the community, if any. */
  viewerOwnRole: string | null;
  /** The viewer's roster role in the space's parent, if any. */
  viewerParentRole: string | null;
}

/**
 * SEC-158: whether the viewer may read a thread posted in a community, the
 * rule the thread page applies (`ForumThreadsService.assertVisibleOr404`
 * through `isCommunityThreadHiddenFrom`, and the browse lists through
 * `applyCommunityAccessFilter`):
 *
 * - a flat thread belongs to no roster and is readable by everyone;
 * - a thread whose community row is gone is readable by nobody (ENG-745:
 *   the thread page fails closed on a missing row);
 * - the community's takedown, archive and parent closures
 *   (`isCommunityOpenToViewer`, SEC-168) close it to everyone they close the
 *   thread page to, a cross-posted thread included: a takedown leaves only
 *   the community's staff, an archive or a closed parent only viewers with a
 *   role in it;
 * - a cross-posted thread then skips the tier gate (PRD-407);
 * - a gated tier (`isGatedTier`, every tier but `public`) is readable only
 *   with an effective role: a top-level community's own roster row, inside a
 *   space a space row backed by a parent row, or parent staff standing
 *   (`resolveEffectiveRole`, which reads the two roster rows exactly as
 *   `ownRosterRowCountsSql` and `parentStaffOfSpaceSql` do).
 */
export function isForumThreadCommunityReadable(
  access: ForumThreadCommunityAccess,
): boolean {
  if (access.communityId === null) return true;
  if (!access.hasCommunityRow) return false;
  if (!access.isCommunityOpenToViewer) return false;
  if (access.isThreadCrossPosted) return true;
  if (
    access.accessTier !== null &&
    !isGatedTier(access.accessTier as AccessTier)
  ) {
    return true;
  }
  const effectiveRole = resolveEffectiveRole({
    isSpace: access.isSpace,
    ownRole: asRosterRole(access.viewerOwnRole),
    parentRole: asRosterRole(access.viewerParentRole),
  });
  return effectiveRole !== null;
}

// The viewer's roster role in the community aliased `community` and in its
// parent, for the viewer id bound as `viewerParameter` (a `$n` placeholder).
// A NULL viewer matches no row, so a signed-out caller holds no role.
function viewerRosterRolesSql(viewerParameter: string): string {
  return `(
          SELECT "own_member"."role"::text FROM "community_members" "own_member"
          WHERE "own_member"."community_id" = "community"."id"
            AND "own_member"."user_id" = ${viewerParameter}::uuid
          LIMIT 1
        ) AS "viewerOwnRole",
        (
          SELECT "parent_member"."role"::text FROM "community_members" "parent_member"
          WHERE "parent_member"."community_id" = "community"."parent_id"
            AND "parent_member"."user_id" = ${viewerParameter}::uuid
          LIMIT 1
        ) AS "viewerParentRole"`;
}

// `forumThreadCommunityOpenSql` writes the viewer as a named `:<parameter>`,
// which these raw `$n` queries never bind, so it is called with this
// placeholder and every `:<placeholder>` is then swapped for the `$n` the
// viewer is bound to (the technique `funding-saver-visibility.ts` uses).
const CLOSURE_VIEWER_PLACEHOLDER = 'forumPhotoClosureViewerId';

// SEC-168: the community's takedown, archive and parent closures for the
// thread aliased `t` and the viewer bound as `viewerParameter`. A NULL
// viewer holds no role, so a signed-out caller is closed out of an archived
// or taken-down community, and a missing community row reads false.
function forumThreadCommunityOpenForViewerSql(viewerParameter: string): string {
  return forumThreadCommunityOpenSql('t', CLOSURE_VIEWER_PLACEHOLDER)
    .split(`:${CLOSURE_VIEWER_PLACEHOLDER}`)
    .join(`${viewerParameter}::uuid`);
}

// SEC-158: the thread's community columns a forum photo lookup selects, read
// off the `communities` row aliased `community` (LEFT JOINed on the thread
// aliased `t`) and the viewer bound as `viewerParameter`.
function forumThreadCommunitySelectSql(viewerParameter: string): string {
  return `t."community_id" AS "threadCommunityId",
        t."cross_posted" AS "isThreadCrossPosted",
        ("community"."id" IS NOT NULL) AS "hasCommunityRow",
        ${forumThreadCommunityOpenForViewerSql(viewerParameter)} AS "isCommunityOpenToViewer",
        "community"."access_tier" AS "communityAccessTier",
        ("community"."parent_id" IS NOT NULL) AS "isCommunitySpace",
        ${viewerRosterRolesSql(viewerParameter)}`;
}

const FORUM_THREAD_COMMUNITY_JOIN_SQL = `LEFT JOIN "communities" "community" ON "community"."id" = t."community_id"`;

/** The community columns `forumThreadCommunitySelectSql` selects. */
interface ForumThreadCommunityRow {
  threadCommunityId?: string | null;
  isThreadCrossPosted?: boolean | null;
  hasCommunityRow?: boolean | null;
  isCommunityOpenToViewer?: boolean | null;
  communityAccessTier?: string | null;
  isCommunitySpace?: boolean | null;
  viewerOwnRole?: string | null;
  viewerParentRole?: string | null;
}

function isForumRowCommunityReadable(row: ForumThreadCommunityRow): boolean {
  return isForumThreadCommunityReadable({
    communityId: row.threadCommunityId ?? null,
    isThreadCrossPosted: row.isThreadCrossPosted === true,
    // A NULL here can only come from a malformed row; read it as a present
    // community, so the tier gate still applies.
    hasCommunityRow: row.hasCommunityRow !== false,
    // A NULL here can only come from a malformed row; read it as closed, the
    // refusing answer.
    isCommunityOpenToViewer: row.isCommunityOpenToViewer === true,
    accessTier: row.communityAccessTier ?? null,
    isSpace: row.isCommunitySpace === true,
    viewerOwnRole: row.viewerOwnRole ?? null,
    viewerParentRole: row.viewerParentRole ?? null,
  });
}

// The forum's moderation subject types (`ForumPostsService.SUBJECT_TYPES`): a
// takedown of an opening post is filed under `post`, of a reply under `reply`.
const FORUM_POST_SUBJECT_TYPES_SQL = `('post', 'reply')`;

// TRUE when the post aliased `p` (in thread `t`) may not be shown: the same
// three conditions `toForumPostResponse` folds into `blanked`, plus the
// thread-level tombstone every forum read gates on.
const FORUM_POST_WITHDRAWN_SQL = `(
    p."deleted_at" IS NOT NULL
    OR t."deleted_at" IS NOT NULL
    OR EXISTS (
      SELECT 1 FROM "content_moderation" "photo_moderation"
      WHERE "photo_moderation"."subject_type" IN ${FORUM_POST_SUBJECT_TYPES_SQL}
        AND "photo_moderation"."subject_id" = p."id"::text
        AND ("photo_moderation"."hidden_at" IS NOT NULL
          OR "photo_moderation"."removed_at" IS NOT NULL)
    )
  )`;

interface ForumPhotoRow extends ForumThreadCommunityRow {
  storageKey: string | null;
  postAuthorId: string;
  postAuthorStatus: string | null;
  isThreadAnonymous: boolean;
  threadAuthorId: string | null;
  isWithdrawn: boolean;
}

function firstRow<Row>(rows: unknown): Row | null {
  return Array.isArray(rows) && rows.length > 0 ? (rows[0] as Row) : null;
}

/**
 * The photo at `photoIndex` of forum post `postId`, reconciled exactly as
 * `toPostPhotoViews` reconciles it: the `forum_post_photo` rows in `position`
 * order whenever the post has any, otherwise the legacy `forum_post.image`
 * column as a one-photo gallery. `null` when the post does not exist.
 *
 * SEC-158: `viewerId` is the member asking, whose roster roles decide
 * `isCommunityReadableByViewer`; `null` answers for a signed-out caller.
 */
export async function findForumPhotoByReference(
  runner: RawQueryRunner,
  postId: string,
  photoIndex: number,
  viewerId: string | null = null,
): Promise<ForumPhotoServingState | null> {
  const rows = await runner.query(
    `SELECT
        CASE
          WHEN EXISTS (
            SELECT 1 FROM "forum_post_photo" "gallery_probe"
            WHERE "gallery_probe"."post_id" = p."id"
          )
          THEN (
            SELECT "gallery_photo"."storage_key" FROM "forum_post_photo" "gallery_photo"
            WHERE "gallery_photo"."post_id" = p."id"
            ORDER BY "gallery_photo"."position" ASC
            OFFSET $2::int LIMIT 1
          )
          WHEN $2::int = 0 THEN p."image"
          ELSE NULL
        END AS "storageKey",
        p."author_id" AS "postAuthorId",
        "post_author"."status" AS "postAuthorStatus",
        t."is_anonymous" AS "isThreadAnonymous",
        t."author_id" AS "threadAuthorId",
        ${FORUM_POST_WITHDRAWN_SQL} AS "isWithdrawn",
        ${forumThreadCommunitySelectSql('$3')}
      FROM "forum_post" p
      INNER JOIN "forum_thread" t ON t."id" = p."thread_id"
      LEFT JOIN "users" "post_author" ON "post_author"."id" = p."author_id"
      ${FORUM_THREAD_COMMUNITY_JOIN_SQL}
      WHERE p."id" = $1
      LIMIT 1`,
    [postId, photoIndex, viewerId],
  );
  const row = firstRow<ForumPhotoRow>(rows);
  if (!row) return null;
  return {
    storageKey: row.storageKey ?? null,
    postAuthorId: row.postAuthorId,
    postAuthorStatus: row.postAuthorStatus ?? null,
    isThreadAnonymous: row.isThreadAnonymous === true,
    threadAuthorId: row.threadAuthorId ?? null,
    isWithdrawn: row.isWithdrawn === true,
    isCommunityReadableByViewer: isForumRowCommunityReadable(row),
  };
}

/** What the raw key route needs about the forum post a key belongs to. */
export interface ForumPhotoKeyState {
  isThreadAnonymous: boolean;
  isWithdrawn: boolean;
  /** SEC-158: as on `ForumPhotoServingState`, for the viewer the lookup was
   *  asked for (a signed-out caller when none). */
  isCommunityReadableByViewer: boolean;
}

interface ForumPhotoKeyRow extends ForumThreadCommunityRow {
  isThreadAnonymous: boolean;
  isWithdrawn: boolean;
}

/**
 * The forum post that holds `storageKey`, as a photo row or as the legacy
 * `forum_post.image` column, or `null` when no forum post holds it (an
 * orphaned upload, or a key the member used somewhere else).
 *
 * The photo row is read first through `UQ_forum_post_photo_storage_key`. The
 * legacy column has no index, so that second read scans `forum_post`; the
 * caller asks for it (`isLegacyColumnRead`) only for a raw `forum-photos/...`
 * key requested by a member who is neither the uploader nor staff, which no
 * read hands out any more (every reader receives the reference), so it is the
 * rare path of an old copied URL. A key of another kind (the composer uploads
 * as `work-image`) is checked against the indexed photo rows alone.
 *
 * SEC-158: `viewerId` is the caller, whose roster roles decide
 * `isCommunityReadableByViewer`; `null` answers for a signed-out caller.
 */
export async function findForumPhotoKeyState(
  runner: RawQueryRunner,
  storageKey: string,
  isLegacyColumnRead = true,
  viewerId: string | null = null,
): Promise<ForumPhotoKeyState | null> {
  const selectSql = `SELECT
        t."is_anonymous" AS "isThreadAnonymous",
        ${FORUM_POST_WITHDRAWN_SQL} AS "isWithdrawn",
        ${forumThreadCommunitySelectSql('$2')}
      FROM "forum_post" p
      INNER JOIN "forum_thread" t ON t."id" = p."thread_id"
      ${FORUM_THREAD_COMMUNITY_JOIN_SQL}`;
  const fromPhotoRow = firstRow<ForumPhotoKeyRow>(
    await runner.query(
      `${selectSql}
      INNER JOIN "forum_post_photo" "keyed_photo" ON "keyed_photo"."post_id" = p."id"
      WHERE "keyed_photo"."storage_key" = $1
      LIMIT 1`,
      [storageKey, viewerId],
    ),
  );
  const row =
    fromPhotoRow ??
    (isLegacyColumnRead
      ? firstRow<ForumPhotoKeyRow>(
          await runner.query(`${selectSql} WHERE p."image" = $1 LIMIT 1`, [
            storageKey,
            viewerId,
          ]),
        )
      : null);
  if (!row) return null;
  return {
    isThreadAnonymous: row.isThreadAnonymous === true,
    isWithdrawn: row.isWithdrawn === true,
    isCommunityReadableByViewer: isForumRowCommunityReadable(row),
  };
}

// A listing is public only while it is `live` and carries no takedown on its
// slug under the directory's subject types (`DirectoryService.SUBJECT_TYPES`,
// `excludeModeratedListings`). The alias `listing` names the listings row.
const LISTING_WITHDRAWN_SQL = `(
    "listing"."status" <> 'live'
    OR EXISTS (
      SELECT 1 FROM "content_moderation" "listing_moderation"
      WHERE "listing_moderation"."subject_type" IN ('business', 'listing')
        AND "listing_moderation"."subject_id" = "listing"."slug"
        AND ("listing_moderation"."hidden_at" IS NOT NULL
          OR "listing_moderation"."removed_at" IS NOT NULL)
    )
  )`;

// A review is taken down under the `review` subject type, keyed by its id
// (`DirectoryService.REVIEW_SUBJECT_TYPE`, `excludeModeratedReviews`). The
// alias `review` names the listing_reviews row.
const REVIEW_TAKEN_DOWN_SQL = `EXISTS (
    SELECT 1 FROM "content_moderation" "review_moderation"
    WHERE "review_moderation"."subject_type" = 'review'
      AND "review_moderation"."subject_id" = "review"."id"::text
      AND ("review_moderation"."hidden_at" IS NOT NULL
        OR "review_moderation"."removed_at" IS NOT NULL)
  )`;

// An event cover stops being public once the event is taken down under the
// `event` subject type, keyed by its id (`EventsService`). A cancelled event
// keeps its cover: its page stays readable, cover included. The alias `event`
// names the events row.
const EVENT_WITHDRAWN_SQL = `EXISTS (
    SELECT 1 FROM "content_moderation" "event_moderation"
    WHERE "event_moderation"."subject_type" = 'event'
      AND "event_moderation"."subject_id" = "event"."id"::text
      AND ("event_moderation"."hidden_at" IS NOT NULL
        OR "event_moderation"."removed_at" IS NOT NULL)
  )`;

// A community's cover and avatar stop being public once it is taken down
// under the `community` subject type, keyed by its slug
// (`CommunityPublicService`). The alias `community` names the row.
const COMMUNITY_TAKEN_DOWN_SQL = `EXISTS (
    SELECT 1 FROM "content_moderation" "community_moderation"
    WHERE "community_moderation"."subject_type" = 'community'
      AND "community_moderation"."subject_id" = "community"."slug"
      AND ("community_moderation"."hidden_at" IS NOT NULL
        OR "community_moderation"."removed_at" IS NOT NULL)
  )`;

/** A row-photo reference: every reference kind but the forum's. */
export type RowPhotoReference = Exclude<
  PublicMediaReference,
  { kind: 'forum-post-photo' }
>;

/** What the serve route needs about the photo a row-photo reference names. */
export interface RowPhotoState {
  /** The stored value, or `null` for an empty slot. It may be an external
   *  URL; the caller accepts only a member storage key. */
  value: string | null;
  /**
   * The photo's surface is no longer public: a listing out of `live` or
   * under a takedown, and for a review also the review's own takedown, the
   * same rules the directory reads apply. An event cover of a taken-down
   * event, and a community cover or avatar of a taken-down
   * community, are withdrawn too.
   */
  isWithdrawn: boolean;
}

/**
 * The photo a row-photo reference names: a listing gallery entry's `image`,
 * a listing owner's cover `image`, a review's `photo`, an event's or a
 * community's `cover_image_url`, or a community's `avatar_image_url`, with
 * whether its surface is withdrawn. `null` when the row does not exist.
 */
export async function findRowPhotoState(
  runner: RawQueryRunner,
  reference: RowPhotoReference,
): Promise<RowPhotoState | null> {
  let rows: unknown;
  switch (reference.kind) {
    case 'listing-gallery-photo':
      rows = await runner.query(
        `SELECT "listing"."photo_gallery" -> $2::int ->> 'image' AS "value",
            ${LISTING_WITHDRAWN_SQL} AS "isWithdrawn"
          FROM "listings" "listing" WHERE "listing"."id" = $1 LIMIT 1`,
        [reference.listingId, reference.photoIndex],
      );
      break;
    case 'listing-cover-photo':
      rows = await runner.query(
        `SELECT "listing"."cover_photo" ->> 'image' AS "value",
            ${LISTING_WITHDRAWN_SQL} AS "isWithdrawn"
          FROM "listings" "listing" WHERE "listing"."id" = $1 LIMIT 1`,
        [reference.listingId],
      );
      break;
    case 'listing-shop-item-photo':
      rows = await runner.query(
        `SELECT "listing"."shop_items" AS "shopItems",
            ${LISTING_WITHDRAWN_SQL} AS "isWithdrawn"
          FROM "listings" "listing" WHERE "listing"."id" = $1 LIMIT 1`,
        [reference.listingId],
      );
      break;
    case 'listing-menu-file':
      rows = await runner.query(
        `SELECT "listing"."menu" -> 'file' ->> 'url' AS "value",
            ${LISTING_WITHDRAWN_SQL} AS "isWithdrawn"
          FROM "listings" "listing" WHERE "listing"."id" = $1 LIMIT 1`,
        [reference.listingId],
      );
      break;
    case 'listing-review-photo':
      rows = await runner.query(
        `SELECT "review"."photo" AS "value",
            (${REVIEW_TAKEN_DOWN_SQL} OR ${LISTING_WITHDRAWN_SQL}) AS "isWithdrawn"
          FROM "listing_reviews" "review"
          INNER JOIN "listings" "listing" ON "listing"."id" = "review"."listing_id"
          WHERE "review"."id" = $1 LIMIT 1`,
        [reference.reviewId],
      );
      break;
    case 'event-cover-photo':
      rows = await runner.query(
        `SELECT "event"."cover_image_url" AS "value",
            ${EVENT_WITHDRAWN_SQL} AS "isWithdrawn"
          FROM "events" "event" WHERE "event"."id" = $1 LIMIT 1`,
        [reference.eventId],
      );
      break;
    case 'community-cover-photo':
      rows = await runner.query(
        `SELECT "community"."cover_image_url" AS "value",
            ${COMMUNITY_TAKEN_DOWN_SQL} AS "isWithdrawn"
          FROM "communities" "community" WHERE "community"."id" = $1 LIMIT 1`,
        [reference.communityId],
      );
      break;
    case 'community-avatar-photo':
      rows = await runner.query(
        `SELECT "community"."avatar_image_url" AS "value",
            ${COMMUNITY_TAKEN_DOWN_SQL} AS "isWithdrawn"
          FROM "communities" "community" WHERE "community"."id" = $1 LIMIT 1`,
        [reference.communityId],
      );
      break;
  }
  const row = firstRow<{
    value?: string | null;
    shopItems?: unknown;
    isWithdrawn: boolean;
  }>(rows);
  if (!row) return null;
  const value =
    reference.kind === 'listing-shop-item-photo'
      ? shopItemPhotoAt(row.shopItems, reference.itemIndex)
      : (row.value ?? null);
  return { value, isWithdrawn: row.isWithdrawn === true };
}

/** The photo key of shop item `itemIndex` in the normalized list
 *  `toListingShopItemViews` renders, so the index means the same thing on
 *  the read that built the reference and the lookup that resolves it. */
function shopItemPhotoAt(shopItems: unknown, itemIndex: number): string | null {
  return normalizeListingShopItems(shopItems)[itemIndex]?.photo?.image ?? null;
}

/** A row of one batched lookup, keyed by its uuid. */
interface BatchRow {
  id: string;
  [column: string]: unknown;
}

function rowsById(rows: unknown): Map<string, BatchRow> {
  const byId = new Map<string, BatchRow>();
  if (!Array.isArray(rows)) return byId;
  for (const row of rows as BatchRow[]) {
    byId.set(String(row.id).toLowerCase(), row);
  }
  return byId;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

/** The `image` of the entry at `index` of a stored jsonb gallery. */
function galleryImageAt(gallery: unknown, index: number): string | null {
  if (!Array.isArray(gallery)) return null;
  const entry: unknown = gallery[index];
  return entry !== null && typeof entry === 'object'
    ? stringOrNull((entry as { image?: unknown }).image)
    : null;
}

/** The one id each reference kind is looked up by. */
function referenceRowId(reference: PublicMediaReference): string {
  switch (reference.kind) {
    case 'forum-post-photo':
      return reference.postId;
    case 'listing-gallery-photo':
    case 'listing-cover-photo':
    case 'listing-shop-item-photo':
    case 'listing-menu-file':
      return reference.listingId;
    case 'listing-review-photo':
      return reference.reviewId;
    case 'event-cover-photo':
      return reference.eventId;
    case 'community-cover-photo':
    case 'community-avatar-photo':
      return reference.communityId;
  }
}

// The one query per table the write path runs, each keyed `id = ANY($1)`.
type BatchTable = 'forum' | 'listing' | 'review' | 'event' | 'community';

function batchTableOf(reference: PublicMediaReference): BatchTable {
  switch (reference.kind) {
    case 'forum-post-photo':
      return 'forum';
    case 'listing-gallery-photo':
    case 'listing-cover-photo':
    case 'listing-shop-item-photo':
    case 'listing-menu-file':
      return 'listing';
    case 'listing-review-photo':
      return 'review';
    case 'event-cover-photo':
      return 'event';
    case 'community-cover-photo':
    case 'community-avatar-photo':
      return 'community';
  }
}

const BATCH_SQL: Record<BatchTable, string> = {
  // The forum gallery reconciled as `toPostPhotoViews` reconciles it: the
  // photo rows in `position` order, else the legacy `image` column.
  forum: `SELECT p."id" AS "id", p."image" AS "image",
      ARRAY(
        SELECT "gallery_photo"."storage_key" FROM "forum_post_photo" "gallery_photo"
        WHERE "gallery_photo"."post_id" = p."id"
        ORDER BY "gallery_photo"."position" ASC
      ) AS "photoKeys"
    FROM "forum_post" p WHERE p."id" = ANY($1::uuid[])`,
  listing: `SELECT "id", "photo_gallery" AS "photoGallery", "cover_photo" AS "coverPhoto",
      "shop_items" AS "shopItems", "menu" -> 'file' ->> 'url' AS "menuFileUrl"
    FROM "listings" WHERE "id" = ANY($1::uuid[])`,
  review: `SELECT "id", "photo" FROM "listing_reviews" WHERE "id" = ANY($1::uuid[])`,
  event: `SELECT "id", "cover_image_url" AS "coverImageUrl"
    FROM "events" WHERE "id" = ANY($1::uuid[])`,
  community: `SELECT "id", "cover_image_url" AS "coverImageUrl", "avatar_image_url" AS "avatarImageUrl"
    FROM "communities" WHERE "id" = ANY($1::uuid[])`,
};

/** The stored value one reference names, read off its batched row. */
function valueFromRow(
  reference: PublicMediaReference,
  row: BatchRow,
): string | null {
  switch (reference.kind) {
    case 'forum-post-photo': {
      const photoKeys = Array.isArray(row.photoKeys) ? row.photoKeys : [];
      if (photoKeys.length > 0) {
        return stringOrNull(photoKeys[reference.photoIndex]);
      }
      return reference.photoIndex === 0 ? stringOrNull(row.image) : null;
    }
    case 'listing-gallery-photo':
      return galleryImageAt(row.photoGallery, reference.photoIndex);
    case 'listing-cover-photo':
      return row.coverPhoto !== null && typeof row.coverPhoto === 'object'
        ? stringOrNull((row.coverPhoto as { image?: unknown }).image)
        : null;
    case 'listing-shop-item-photo':
      return shopItemPhotoAt(row.shopItems, reference.itemIndex);
    case 'listing-menu-file':
      return stringOrNull(row.menuFileUrl);
    case 'listing-review-photo':
      return stringOrNull(row.photo);
    case 'event-cover-photo':
    case 'community-cover-photo':
      return stringOrNull(row.coverImageUrl);
    case 'community-avatar-photo':
      return stringOrNull(row.avatarImageUrl);
  }
}

/**
 * The stored values a set of public media references name, for the write
 * path (`StorageKeyOwnershipInterceptor`), which needs the keys alone and
 * applies its own ownership rule to them. One query per table, each keyed
 * `id = ANY($1)`, however many references the body carries. The answer is in
 * the order of `references`, `null` where nothing is stored.
 */
export async function findPublicMediaReferenceValues(
  runner: RawQueryRunner,
  references: readonly PublicMediaReference[],
): Promise<Array<string | null>> {
  const idsByTable = new Map<BatchTable, Set<string>>();
  for (const reference of references) {
    const table = batchTableOf(reference);
    const ids = idsByTable.get(table) ?? new Set<string>();
    ids.add(referenceRowId(reference).toLowerCase());
    idsByTable.set(table, ids);
  }
  const rowsByTable = new Map<BatchTable, Map<string, BatchRow>>();
  for (const [table, ids] of idsByTable) {
    rowsByTable.set(
      table,
      rowsById(await runner.query(BATCH_SQL[table], [[...ids]])),
    );
  }
  return references.map((reference) => {
    const row = rowsByTable
      .get(batchTableOf(reference))
      ?.get(referenceRowId(reference).toLowerCase());
    return row ? valueFromRow(reference, row) : null;
  });
}

// SEC-124: the roster roles that keep reading a community's interior after
// a platform takedown of the community (`assertCommunityInteriorReadable`
// admits the community's own staff). Spelled out here so this file needs no
// import of the community staff helpers and their service dependencies.
const COMMUNITY_INTERIOR_STAFF_ROLES: ReadonlySet<string> = new Set<string>([
  RosterRole.Owner,
  RosterRole.CoOwner,
  RosterRole.Mod,
]);

/** One community post that stores a raw key as its `image` (SEC-124). */
export interface CommunityPostPhotoKeyHolder {
  /** The post is tombstoned (`deleted_at`), or hidden or removed through
   *  content moderation under the post's subject types. Every read blanks
   *  such a post's image, for the community's own staff too. */
  isPostWithdrawn: boolean;
  /** `null` for a flat (global) post, which belongs to no roster. */
  communityId: string | null;
  /** False when the post names a community whose row is gone. */
  hasCommunityRow: boolean;
  accessTier: string | null;
  isArchived: boolean;
  isSpace: boolean;
  /** The community is hidden or removed under the `community` subject type. */
  isCommunityTakenDown: boolean;
  /** A space whose parent is gone, archived or taken down. */
  isParentClosed: boolean;
  /** The viewer's own roster role in the community, if any. */
  viewerOwnRole: string | null;
  /** The viewer's roster role in the space's parent, if any. */
  viewerParentRole: string | null;
}

/** Who asks for a raw key a community post may hold. */
export interface CommunityPostPhotoViewer {
  userId: string;
  /** The account is `active`. The community board is a signed-in member
   *  surface, so any other account reads no post photo. */
  isActiveMember: boolean;
}

/** What the raw key route decides about a key community posts hold. */
export interface CommunityPostPhotoKeyState {
  /** A holding post is withdrawn, or its community is taken down. Staff are
   *  still served such a photo, never into a shared cache. */
  isWithdrawn: boolean;
  /** Every holding post is one this viewer may read on the community board
   *  with its image showing (`isCommunityPostPhotoReadable`). */
  isReadableByViewer: boolean;
}

// TRUE when the community aliased `community` is a space whose parent row is
// gone, archived, or hidden or removed under the `community` subject type:
// the parent closure of `assertCommunityInteriorReadable`.
const COMMUNITY_PARENT_CLOSED_SQL = `(
    "community"."parent_id" IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM "communities" "parent_community"
      WHERE "parent_community"."id" = "community"."parent_id"
        AND "parent_community"."archived_at" IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM "content_moderation" "parent_moderation"
          WHERE "parent_moderation"."subject_type" = 'community'
            AND "parent_moderation"."subject_id" = "parent_community"."slug"
            AND ("parent_moderation"."hidden_at" IS NOT NULL
              OR "parent_moderation"."removed_at" IS NOT NULL)
        )
    )
  )`;

// TRUE when the community post aliased `p` is tombstoned or taken down under
// the post's subject types (`CommunityPostsService.SUBJECT_TYPES`): the
// three conditions `toCommunityPost` folds into `blanked`.
const COMMUNITY_POST_WITHDRAWN_SQL = `(
    p."deleted_at" IS NOT NULL
    OR EXISTS (
      SELECT 1 FROM "content_moderation" "post_moderation"
      WHERE "post_moderation"."subject_type" IN ('post', 'reply')
        AND "post_moderation"."subject_id" = p."id"::text
        AND ("post_moderation"."hidden_at" IS NOT NULL
          OR "post_moderation"."removed_at" IS NOT NULL)
    )
  )`;

interface CommunityPostPhotoKeyRow {
  isPostWithdrawn: boolean | null;
  communityId: string | null;
  hasCommunityRow: boolean | null;
  accessTier: string | null;
  isArchived: boolean | null;
  isSpace: boolean | null;
  isCommunityTakenDown: boolean | null;
  isParentClosed: boolean | null;
  viewerOwnRole: string | null;
  viewerParentRole: string | null;
}

/**
 * SEC-124: every community post that stores `storageKey` as its `image`,
 * with the board's read conditions and the roster roles of `viewerId` (or
 * none for a signed-out caller). Read through
 * `IDX_community_posts_image`, a partial index on the rows that carry an
 * image. Community replies carry no image, so the posts are the only rows.
 */
export async function findCommunityPostPhotoKeyHolders(
  runner: RawQueryRunner,
  storageKey: string,
  viewerId: string | null,
): Promise<CommunityPostPhotoKeyHolder[]> {
  const rows = await runner.query(
    `SELECT
        ${COMMUNITY_POST_WITHDRAWN_SQL} AS "isPostWithdrawn",
        p."community_id" AS "communityId",
        ("community"."id" IS NOT NULL) AS "hasCommunityRow",
        "community"."access_tier" AS "accessTier",
        ("community"."archived_at" IS NOT NULL) AS "isArchived",
        ("community"."parent_id" IS NOT NULL) AS "isSpace",
        ${COMMUNITY_TAKEN_DOWN_SQL} AS "isCommunityTakenDown",
        ${COMMUNITY_PARENT_CLOSED_SQL} AS "isParentClosed",
        ${viewerRosterRolesSql('$2')}
      FROM "community_posts" p
      LEFT JOIN "communities" "community" ON "community"."id" = p."community_id"
      WHERE p."image" = $1 AND p."image" IS NOT NULL`,
    [storageKey, viewerId],
  );
  if (!Array.isArray(rows)) return [];
  return (rows as CommunityPostPhotoKeyRow[]).map((row) => ({
    // A NULL here can only come from a malformed row; read it as the
    // refusing answer, so an unexpected shape never opens a photo.
    isPostWithdrawn: row.isPostWithdrawn !== false,
    communityId: row.communityId ?? null,
    hasCommunityRow: row.hasCommunityRow === true,
    accessTier: row.accessTier ?? null,
    isArchived: row.isArchived !== false,
    isSpace: row.isSpace === true,
    isCommunityTakenDown: row.isCommunityTakenDown !== false,
    isParentClosed: row.isParentClosed !== false,
    viewerOwnRole: row.viewerOwnRole ?? null,
    viewerParentRole: row.viewerParentRole ?? null,
  }));
}

function asRosterRole(value: string | null): RosterRole | null {
  return value !== null &&
    (Object.values(RosterRole) as string[]).includes(value)
    ? (value as RosterRole)
    : null;
}

/**
 * SEC-124: whether `viewer` may read the photo of one holding post, by the
 * rules the community board applies (`CommunityPostsService.assertViewable`
 * and `toCommunityPost`):
 *
 * - a withdrawn post shows no image to anyone;
 * - the board is a signed-in surface, so a signed-out caller or an account
 *   that is not active reads none;
 * - a flat post belongs to no roster and is readable by any active member;
 * - a community takedown closes the interior to everyone but the
 *   community's own staff, an archive to everyone off the roster, and a
 *   space whose parent is closed to everyone with no effective role;
 * - every tier but `public` is readable only with an effective role.
 */
export function isCommunityPostPhotoReadable(
  holder: CommunityPostPhotoKeyHolder,
  viewer: CommunityPostPhotoViewer | null,
): boolean {
  if (holder.isPostWithdrawn) return false;
  if (!viewer || !viewer.isActiveMember) return false;
  if (holder.communityId === null) return true;
  if (!holder.hasCommunityRow || holder.accessTier === null) return false;
  const effectiveRole = resolveEffectiveRole({
    isSpace: holder.isSpace,
    ownRole: asRosterRole(holder.viewerOwnRole),
    parentRole: asRosterRole(holder.viewerParentRole),
  });
  if (
    holder.isCommunityTakenDown &&
    !(
      effectiveRole !== null &&
      COMMUNITY_INTERIOR_STAFF_ROLES.has(effectiveRole)
    )
  ) {
    return false;
  }
  if (holder.isArchived && effectiveRole === null) return false;
  if (holder.isSpace && holder.isParentClosed && effectiveRole === null) {
    return false;
  }
  if (isGatedTier(holder.accessTier as AccessTier) && effectiveRole === null) {
    return false;
  }
  return true;
}

/**
 * SEC-124: the verdict on a raw key community posts hold, or `null` when no
 * community post holds it (the key keeps serving as before). When several
 * posts hold the same key, the photo is readable only when every holder is,
 * and withdrawn when any holder is: the refusing answer wins.
 */
export async function findCommunityPostPhotoKeyState(
  runner: RawQueryRunner,
  storageKey: string,
  viewer: CommunityPostPhotoViewer | null,
): Promise<CommunityPostPhotoKeyState | null> {
  const holders = await findCommunityPostPhotoKeyHolders(
    runner,
    storageKey,
    viewer?.userId ?? null,
  );
  if (holders.length === 0) return null;
  return {
    isWithdrawn: holders.some(
      (holder) => holder.isPostWithdrawn || holder.isCommunityTakenDown,
    ),
    isReadableByViewer: holders.every((holder) =>
      isCommunityPostPhotoReadable(holder, viewer),
    ),
  };
}

/** Which tables may hold a raw key of a given kind (SEC-125). */
export interface RowPhotoKeyHolderTables {
  /** Listing gallery, cover, shop items and menu file, and review photos.
   *  These reads scan `listings` (its jsonb slots carry no index), so the
   *  caller asks for them only for the listing kinds. */
  includesListings: boolean;
}

/** What the raw key route decides about a key a row-photo slot holds. */
export interface RowPhotoKeyState {
  /**
   * A holding surface is withdrawn for this viewer: the verdict
   * `findRowPhotoState` gives the same slot's reference (a listing out of
   * `live` or under a takedown, a review takedown, an event or community
   * takedown). A listing's owner and its active co-managers are exempt for
   * the listing's own slots, since their editor reads the raw keys.
   */
  isWithdrawn: boolean;
}

// TRUE when `$2` is the owner or an active co-manager of the listing aliased
// `listing`: the members whose editor wire carries the listing's raw keys
// (`toListingShopItemViews` and the cover and gallery views without a
// reference id). FALSE for a signed-out caller.
const LISTING_EDITOR_SQL = `(
    $2::uuid IS NOT NULL
    AND (
      "listing"."owner_id" = $2::uuid
      OR EXISTS (
        SELECT 1 FROM "listing_co_managers" "listing_editor"
        WHERE "listing_editor"."listing_id" = "listing"."id"
          AND "listing_editor"."user_id" = $2::uuid
          AND "listing_editor"."status" = 'active'
      )
    )
  )`;

// The listing slots that may store a raw key. A slot accepts any of the
// member's own photo kinds (`isPublicPhotoKey`), so every slot is read.
const LISTING_SLOT_HOLDS_KEY_SQL = `(
    "listing"."photo_gallery" @> jsonb_build_array(jsonb_build_object('image', $1::text))
    OR "listing"."cover_photo" ->> 'image' = $1::text
    OR "listing"."shop_items" @> jsonb_build_array(
      jsonb_build_object('photo', jsonb_build_object('image', $1::text))
    )
    OR "listing"."menu" -> 'file' ->> 'url' = $1::text
  )`;

/**
 * SEC-125: the surfaces holding a raw key of a row-photo kind, reduced to
 * whether any of them is withdrawn for `viewerId`, or `null` when no row
 * holds the key (it keeps serving as before). One statement:
 *
 * - an event's `cover_image_url` (`IDX_events_cover_image_url`);
 * - a community's `cover_image_url` or `avatar_image_url`
 *   (`IDX_communities_cover_image_url`, `IDX_communities_avatar_image_url`);
 * - with `includesListings`, a listing's gallery, cover, shop item or menu
 *   file (a scan of `listings`, whose jsonb slots carry no index) and a
 *   review's `photo` (`IDX_listing_reviews_photo`).
 *
 * When several rows hold the key, any withdrawn holder withdraws it.
 */
export async function findRowPhotoKeyState(
  runner: RawQueryRunner,
  storageKey: string,
  viewerId: string | null,
  tables: RowPhotoKeyHolderTables,
): Promise<RowPhotoKeyState | null> {
  const holderSelects = [
    // Each `IS NOT NULL` (and the review's `<> ''`) repeats the predicate
    // of the column's partial index, which the planner cannot infer from an
    // equality on a bound parameter.
    `SELECT ${EVENT_WITHDRAWN_SQL} AS "isWithdrawn"
      FROM "events" "event"
      WHERE "event"."cover_image_url" = $1::text
        AND "event"."cover_image_url" IS NOT NULL`,
    `SELECT ${COMMUNITY_TAKEN_DOWN_SQL} AS "isWithdrawn"
      FROM "communities" "community"
      WHERE ("community"."cover_image_url" = $1::text
          AND "community"."cover_image_url" IS NOT NULL)
        OR ("community"."avatar_image_url" = $1::text
          AND "community"."avatar_image_url" IS NOT NULL)`,
  ];
  if (tables.includesListings) {
    holderSelects.push(
      `SELECT (${LISTING_WITHDRAWN_SQL} AND NOT ${LISTING_EDITOR_SQL}) AS "isWithdrawn"
        FROM "listings" "listing"
        WHERE ${LISTING_SLOT_HOLDS_KEY_SQL}`,
      `SELECT (${REVIEW_TAKEN_DOWN_SQL} OR ${LISTING_WITHDRAWN_SQL}) AS "isWithdrawn"
        FROM "listing_reviews" "review"
        INNER JOIN "listings" "listing" ON "listing"."id" = "review"."listing_id"
        WHERE "review"."photo" = $1::text AND "review"."photo" <> ''`,
    );
  }
  // `$2` (the viewer) is read by the listing branch alone; Postgres refuses
  // a bound parameter no branch references, so it is sent only with it.
  const rows = await runner.query(
    holderSelects.join('\nUNION ALL\n'),
    tables.includesListings ? [storageKey, viewerId] : [storageKey],
  );
  if (!Array.isArray(rows) || rows.length === 0) return null;
  return {
    // Anything but an explicit FALSE reads as withdrawn, so an unexpected
    // NULL never opens a photo.
    isWithdrawn: (rows as Array<{ isWithdrawn: unknown }>).some(
      (row) => row.isWithdrawn !== false,
    ),
  };
}
