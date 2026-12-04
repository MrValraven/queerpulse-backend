import { HttpException, Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Not, Repository } from 'typeorm';
import {
  ContentModerationService,
  ContentModerationState,
} from '../content-moderation/content-moderation.service';
import { POST_MODERATION_SUBJECT } from '../content-moderation/moderation-subject';
import {
  COMMUNITY_POST_CREATED,
  COMMUNITY_REPLY_CREATED,
  CommunityPostCreatedEvent,
  CommunityReplyCreatedEvent,
} from './community.events';
import { nameMarksFor } from '../community-badges/community-badge-response';
import { CommunityNameMarksService } from '../community-badges/community-name-marks.service';
import { Event } from '../events/entities/event.entity';
import { EventPhoto } from '../events/entities/event-photo.entity';
import { IMAGE_SLOT_POLICIES } from '../storage/image-slot/image-slot-policy';
import { ImageSlots } from '../storage/image-slot/image-slots.service';
import { escapeLikeTerm } from '../common/like-escape';
import { foldedHaystack, foldedSearchTerm } from '../search/search-text';
import { MemberLookup, MemberRef } from '../common/member-ref';
import { truncateCharacters } from '../common/text-characters';
import {
  studioShareOrigins,
  textWithoutFirstStudioShareLink,
} from '../studio/studio-share-link';
import { textWithoutFirstCinemaShareLink } from '../cinema/cinema-share-link';
import { markdownLitePlainText } from './markdown-lite-plain-text';
import {
  DEFAULT_LIST_LIMIT,
  PAGE_SIZE,
  normalizePage,
  paginate,
  Paginated,
} from '../common/pagination';
import { MentionNotificationService } from '../mentions/mention-notification.service';
import { NotificationType } from '../notifications/entities/notification.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { BlockFilterService } from '../social/block-filter.service';
import {
  Report,
  ReportStatus,
  ReportSubjectType,
} from '../reports/entities/report.entity';
import { Profile } from '../users/entities/profile.entity';
import { resolveRuleSnapshot } from './community-bans-response';
import {
  type CommunityAct,
  communityActRefusal,
  enforceCommunityAct,
  isRoleInTier,
} from './community-act-gate';
import { isGatedTier, membersOnlyException } from './community-gate';
import { CommunityGovernanceLogService } from './community-governance-log.service';
import { CommunityMembershipService } from './community-membership.service';
import { toStoredPlainTextOrNull } from './community-plain-text';
import { assertCommunityInteriorReadable } from './community-read-gate';
import { communityTakedownProbe } from './community-staff-access';
import {
  CommunityReportDTO,
  toCommunityReportDTO,
} from './community-report-response';
import { communityRefusal } from './community-refusals';
import { RemoveCommunityPostDto } from './dto/remove-community-post.dto';
import { GovernanceLogAction } from './entities/community-governance-log.entity';
import {
  CommunityPostDTO,
  CommunityPostHistoryResponse,
  CommunityReplyDTO,
  CommunityReplyHistoryResponse,
  ReactionAggregate,
  toCommunityPost,
  toCommunityPostHistoryEntry,
  toCommunityReply,
  toCommunityReplyHistoryEntry,
} from './community-response';
import {
  CommunityMember,
  CommunityNotificationLevel,
  RosterRole,
} from './entities/community-member.entity';
import { CommunityPostEdit } from './entities/community-post-edit.entity';
import {
  CommunityPostReaction,
  ReactionKey,
} from './entities/community-post-reaction.entity';
import { CommunityPostReplyEdit } from './entities/community-post-reply-edit.entity';
import { CommunityPostReply } from './entities/community-post-reply.entity';
import { CommunityPost, PostKind } from './entities/community-post.entity';
import { AccessTier, Community } from './entities/community.entity';

export interface CreatePostInput {
  body: string;
  image?: string | null;
  kind?: PostKind;
}

/**
 * Roster-wide post notifications are a fan-out, so they are written in
 * batches: one `createForRecipients` call per chunk of recipients rather than
 * one insert per member. 500 is the chunk size (each chunk is a single
 * multi-row INSERT plus the two batched preference/block filters
 * `createForRecipients` already runs), and 5000 is the hard ceiling on how
 * many members one post may page in a single request. A roster larger than
 * the ceiling gets its first 5000 members in `joined_at` order notified and
 * the rest skipped: the alternative is an unbounded write on the request path,
 * and the fan-out is explicitly best-effort. Raise the ceiling only by moving
 * this off the request path entirely (a queue or a scheduled sweep).
 */
const POST_NOTIFY_CHUNK_SIZE = 500;
const POST_NOTIFY_MAX_RECIPIENTS = 5000;

/**
 * Which members hear about a post at all, by their own per-community
 * `notificationLevel`. `mentions` and `muted` are absent on purpose: a member
 * on `mentions` is still reached through `MentionNotificationService` (that
 * path is untouched by this fan-out), and `muted` means nothing from this
 * community.
 */
const LEVELS_WANTING_EVERY_POST: readonly CommunityNotificationLevel[] = [
  CommunityNotificationLevel.All,
];
const LEVELS_WANTING_ANNOUNCEMENTS: readonly CommunityNotificationLevel[] = [
  CommunityNotificationLevel.All,
  CommunityNotificationLevel.Announcements,
];

/**
 * Who is acting and with which effective role. A space's parent staff act
 * with an inherited role and hold no roster row there, so the gates carry
 * just this pair.
 */
type ActingMember = Pick<CommunityMember, 'userId' | 'role'>;

/**
 * The caller of a nested delete (D5): an `ActingMember`, or an author off
 * the roster (`role: null`), who passes `assertAuthorOrOwnerMod` as the
 * author alone.
 */
type DeletingCaller = Pick<ActingMember, 'userId'> & {
  role: RosterRole | null;
};

/** Input for the flat `POST /community-posts` alias (see `createFlatPost`). */
export interface CreateFlatPostInput {
  body: string;
  communitySlug?: string;
}

// `pinned` is deliberately the only field that maps to a moderator-only
// check (see `updatePost`) — `body`/`kind` stay author-only, per the spec's
// `PATCH posts/:id | author; pin ⇒ mod` guard column.
export type UpdatePostInput = Partial<CreatePostInput> & {
  pinned?: boolean;
};

/** Input for the flat `PATCH /community-posts/:id` alias — author-only,
 * body/kind/image only. Deliberately omits `pinned`: pinning has no meaning
 * without a community to pin *within* (see `CommunityPostsController`'s flat
 * routes doc comment). */
export type UpdateFlatPostInput = Partial<CreatePostInput>;

/**
 * An excerpt reads without a raw Studio URL (Studio rich cards) and without a
 * Cinema film link: a film slug carries the title, and an excerpt feeds
 * mention and reply notifications and public profile activity.
 */
function withoutStudioLink(body: string): string {
  const origins = studioShareOrigins();
  return textWithoutFirstCinemaShareLink(
    textWithoutFirstStudioShareLink(body, origins),
    origins,
  );
}

/**
 * The text an excerpt is cut from. The body's markdown-lite marks leave
 * first (`markdownLitePlainText`), so a notification reads as the words the
 * post shows, and its first Studio link leaves after. Runs before
 * truncation, so a cut always lands on visible text.
 */
function excerptPlainText(body: string): string {
  return withoutStudioLink(markdownLitePlainText(body));
}

@Injectable()
export class CommunityPostsService {
  constructor(
    @InjectRepository(Community)
    private readonly communities: Repository<Community>,
    @InjectRepository(CommunityMember)
    private readonly members: Repository<CommunityMember>,
    @InjectRepository(CommunityPost)
    private readonly posts: Repository<CommunityPost>,
    @InjectRepository(CommunityPostReaction)
    private readonly reactions: Repository<CommunityPostReaction>,
    @InjectRepository(CommunityPostReply)
    private readonly replies: Repository<CommunityPostReply>,
    @InjectRepository(Profile) private readonly profiles: Repository<Profile>,
    private readonly blockFilter: BlockFilterService,
    @InjectRepository(CommunityPostEdit)
    private readonly postEdits: Repository<CommunityPostEdit>,
    @InjectRepository(CommunityPostReplyEdit)
    private readonly replyEdits: Repository<CommunityPostReplyEdit>,
    // Read-only, for `listCommunityReports`'s owner/mod queue. Same
    // cross-module `forFeature` reuse `CommunityAutoFreezeService` already
    // does with this entity in this same module (`Report` is registered once
    // in `CommunitiesModule`, shared by both providers).
    @InjectRepository(Report) private readonly reports: Repository<Report>,
    // Read-only, for the `event_photo` arm of that same queue (TS-13). A photo
    // report reaches a community moderator only through
    // `listCommunityReports`, and the row carries the caption, the uploader
    // and the album's own timestamp. `EventPhoto` is registered once in
    // `CommunitiesModule`, the same cross-module `forFeature` reuse `Report`
    // and `Event` already have there; `EventsModule` provides services and
    // never repositories.
    @InjectRepository(EventPhoto)
    private readonly eventPhotos: Repository<EventPhoto>,
    // Read-only, and only for the title a photo report's excerpt names its
    // gathering by.
    @InjectRepository(Event) private readonly events: Repository<Event>,
    private readonly mentions: MentionNotificationService,
    // Roster-wide fan-out on post creation (see `notifyRosterOfPost`). Batched
    // through `createForRecipients`, the same path
    // `CommunitiesService.notifyRosterArchived` uses.
    private readonly notifications: NotificationsService,
    // The community's own audit trail, for the moderator takedown of a post or
    // reply (PRD-147, `recordTakedown`). Already a provider in
    // `CommunitiesModule` alongside this service, so nothing about the module
    // graph changes; it is the single write path into
    // `community_governance_log` and nothing here inserts into that table
    // directly.
    private readonly governanceLog: CommunityGovernanceLogService,
    private readonly contentModeration: ContentModerationService,
    private readonly eventEmitter: EventEmitter2,
    // The effective-role resolver (own roster row, plus the role parent staff
    // inherit inside a space). Every gate in this service reads it.
    private readonly communityMembership: CommunityMembershipService,
    // One batched read per page of the worn flair and recent-gift mark shown
    // beside each author's name.
    private readonly nameMarks: CommunityNameMarksService,
    // The post photo slot (`community-post-photo` policy). SEC-160: a photo
    // chosen from the member's library as another kind (an avatar, a story
    // cover) is stored as a `work-image` copy; ENG-743: a replaced photo is
    // retired after the edit commits.
    private readonly imageSlots: ImageSlots,
  ) {}

  private readonly logger = new Logger(CommunityPostsService.name);

  // A community post/reply can be taken down under either taxonomy code
  // (`post` / `reply`), keyed by the row's uuid. Reads check both, as
  // `POST_MODERATION_SUBJECT` lists them.
  private static readonly SUBJECT_TYPES = POST_MODERATION_SUBJECT.subjectTypes;

  // The takedown codes the community moderation queue has to check, which is
  // the post/reply pair plus `event_photo` (TS-13). Kept apart from
  // `SUBJECT_TYPES` above so the post/reply FEEDS never widen: only the queue
  // ever holds a photo id, and every id in all three tables is a uuid from a
  // disjoint space, so the wider list can never let one table's takedown
  // answer for another's row.
  private static readonly REPORT_SUBJECT_TYPES = [
    ...POST_MODERATION_SUBJECT.subjectTypes,
    'event_photo',
  ];

  // Owner/co-owner/mod see moderated content (flagged); ordinary
  // members/non-members do not receive hidden content. `co_owner` is a role
  // the owner handed owner-level powers to inside the community (see
  // `RosterRole.CoOwner`), so every staff check in this file treats it exactly
  // as it treats `owner`.
  private static isStaffRole(viewerRole: RosterRole | null): boolean {
    return isRoleInTier(viewerRole, 'staff');
  }

  private static readonly VISIBLE: ContentModerationState = {
    hidden: false,
    removed: false,
  };

  /**
   * The "role" a flat (`/community-posts*`) mutation echo passes into
   * `buildPostDTO`/`mapReply` for its own acting author. A flat/global post
   * has no roster to hold a real `RosterRole` in, so this is a sentinel, not
   * a claim about community membership: it exists only so
   * `toCommunityPost`/`toCommunityReply`'s `isMember` gate doesn't blank out
   * `canEdit`/`canDelete`/`canRestore`/`canViewHistory` for the very author
   * who just performed the action (already verified via `assertAuthorOnly`
   * before any of these are called). `isOwnerOrMod(Member)` is false, so no
   * moderator-only capability can leak through this substitute — a non-author
   * viewer of the same DTO still gets `canManage: false` regardless, since
   * that additionally requires `isAuthor`.
   */
  private static readonly FLAT_VIEWER_ROLE = RosterRole.Member;

  async listPosts(
    slug: string,
    viewerId: string,
    page?: number,
    searchTerm?: string,
  ): Promise<Paginated<CommunityPostDTO>> {
    const community = await this.loadCommunityOr404(slug);
    const viewerRole = await this.assertViewable(community, viewerId);
    const normalizedPage = normalizePage(page);

    const qb = this.posts
      .createQueryBuilder('p')
      .where('p.community_id = :communityId', { communityId: community.id })
      .orderBy('p.pinned', 'DESC')
      .addOrderBy('p.created_at', 'DESC');
    // Case- and accent-insensitive body search ("saude" finds "saúde"), ANDed
    // into the same query as every other filter below so `paginate`'s
    // LIMIT/OFFSET and its `total` both count only matching posts. A
    // community's own posts were unsearchable until now: global search
    // matches communities themselves and never their contents, so "what did
    // we decide about X" had no answer past the point where scrolling
    // stopped being practical.
    const trimmedSearchTerm = searchTerm?.trim();
    if (trimmedSearchTerm) {
      qb.andWhere(
        `${foldedHaystack('p', ['body'])} LIKE ${foldedSearchTerm('searchPattern')} ESCAPE '\\'`,
        { searchPattern: `%${escapeLikeTerm(trimmedSearchTerm)}%` },
      );
    }
    // Blocked-either-way and muted authors' posts are excluded in-query, so
    // `paginate`'s LIMIT/OFFSET and its `total` both count only visible posts.
    // Filtering the fetched rows instead would under-fill every page *and*
    // report a `total` the caller can never page through.
    this.blockFilter.excludeHidden(qb, viewerId, '"p"."author_id"');

    // Moderator-hidden posts leave the query for a non-staff viewer, for the
    // same reason the block filter above does. `toPostDTOs` used to drop them
    // in Node AFTER `paginate` had already counted them into `total` and spent
    // page slots on them, so a page could come back short (or empty) while
    // `total` insisted there was content — infinite scroll and the counters
    // both broke after a moderation sweep (BE-COM-12). Replies have used the
    // in-query filter all along (see `listReplies`).
    if (!CommunityPostsService.isStaffRole(viewerRole)) {
      this.contentModeration.excludeHidden(
        qb,
        CommunityPostsService.SUBJECT_TYPES,
        '"p"."id"',
      );
    }
    return paginate(qb, normalizedPage, (rows) =>
      this.toPostDTOs(rows, community.id, viewerId, viewerRole),
    );
  }

  /**
   * `GET /communities/:slug/posts/:id` — one post, for its permalink page
   * (SOC-02). Before this the only way to read a post was to page through
   * `listPosts` until it appeared, so a "someone replied to your post"
   * notification could only ever land on the top of a timeline.
   *
   * Every gate `listPosts` applies to the same row is applied here, so a
   * permalink can never show what the timeline withholds:
   *
   * - a GATED community (every tier but `public`) refuses a non-member
   *   outright (`assertViewable`): 404 on the `private` tier, 403 on
   *   `request`/`invite`, the same refusal the timeline gives, so holding a
   *   post id proves nothing;
   * - a blocked-either-way or muted author's post is a 404, matching the
   *   in-query `blockFilter.excludeHidden` the timeline runs;
   * - a moderator-hidden post is a 404 for a non-staff viewer, because
   *   `toPostDTOs` drops it and leaves the array empty. Owner/co-owner/mod
   *   still read it, exactly as they still see it in the timeline.
   *
   * A non-member of a PUBLIC community reads the post the same way they read
   * the timeline: the DTO's own `canEdit`/`canDelete` flags stay false, so the
   * page renders it without write affordances.
   */
  async getPost(
    slug: string,
    postId: string,
    viewerId: string,
  ): Promise<CommunityPostDTO> {
    const community = await this.loadCommunityOr404(slug);
    const viewerRole = await this.assertViewable(community, viewerId);
    const post = await this.loadPostOr404(community.id, postId);
    await this.assertPostReadable(post, viewerId, viewerRole);
    const [dto] = await this.toPostDTOs(
      [post],
      post.communityId,
      viewerId,
      viewerRole,
    );
    if (!dto) {
      // `toPostDTOs` withheld it: moderator-hidden, and this viewer is not
      // staff. Same answer as a post that never existed.
      throw communityRefusal('COMMUNITY_POST_NOT_FOUND');
    }
    return dto;
  }

  async createPost(
    slug: string,
    authorId: string,
    dto: CreatePostInput,
  ): Promise<CommunityPostDTO> {
    const community = await this.loadCommunityOr404(slug);
    const membership = await this.enforceBoardAct(
      'contributeToBoard',
      community,
      authorId,
    );
    CommunityPostsService.assertKindAllowed(dto.kind, membership.role);

    const kind = dto.kind ?? PostKind.Post;
    const isAnnouncement = kind === PostKind.Announcement;
    // The `community-post-photo` slot policy. SEC-160: ownership first (the
    // interceptor already ran the strict rule; this is the service
    // backstop). ENG-746: then the public photo rule, because a
    // session-gated or non-image key (a chat or event photo, a menu file)
    // would save and then show to its author alone, so it is refused with
    // the reason code every other photo slot sends. Then the photo is stored
    // as a key of the post's own kind, so the raw key route applies the
    // post's read rules to it (SEC-124).
    const imageWrite = this.imageSlots.begin(authorId);
    const image =
      (await imageWrite.accept(
        dto.image ?? null,
        [],
        IMAGE_SLOT_POLICIES['community-post-photo'],
      )) ?? null;

    // ENG-747: when the save fails, the write discards a copy made for this
    // post, so it never stays as an orphan with its crop row. Best effort;
    // the save's own error is what the caller gets.
    const saved = await imageWrite.commit(() =>
      this.posts.save(
        this.posts.create({
          communityId: community.id,
          authorId,
          body: dto.body,
          image,
          kind,
          // An announcement is auto-pinned. Only an owner/co-owner/mod can
          // publish one (`assertKindAllowed` above), so this is the same staff
          // authority the manual pin in `updatePost` requires, applied at the
          // moment the announcement is made, so the author has no second step
          // to remember. Unpinning it later is the ordinary staff-only
          // `PATCH ... { pinned: false }`.
          pinned: isAnnouncement,
        }),
      ),
    );
    await this.notifyRosterOfPost(community, saved, authorId, isAnnouncement);
    await this.mentions.notify(dto.body, authorId, {
      actorId: authorId,
      source: 'community',
      communitySlug: slug,
      postId: saved.id,
      excerpt: truncateCharacters(excerptPlainText(dto.body), 140),
    });
    // Record the post as public profile activity — but only for PUBLIC
    // communities; the listener drops request/invite/private ones (the
    // `accessTier` is carried so that gate happens off the platform's own
    // visibility model, not a guess). Fire-and-forget: a listener failure must
    // never affect posting.
    this.eventEmitter.emit(COMMUNITY_POST_CREATED, {
      authorId,
      communitySlug: slug,
      communityName: community.name,
      accessTier: community.accessTier,
      postId: saved.id,
      excerpt: truncateCharacters(excerptPlainText(dto.body), 80),
    } satisfies CommunityPostCreatedEvent);
    return this.buildPostDTO(saved, authorId, membership.role);
  }

  // PATCH /communities/:slug/posts/:id. The gate runs before the post is
  // read (R3-05), so a caller off the roster of a private community hears
  // the unknown-slug 404 whether or not the post id is real.
  async updatePost(
    slug: string,
    postId: string,
    actorId: string,
    dto: UpdatePostInput,
  ): Promise<CommunityPostDTO> {
    const community = await this.loadCommunityOr404(slug);
    const membership = await this.enforceBoardAct(
      'editOnBoard',
      community,
      actorId,
    );
    const post = await this.loadPostOr404(community.id, postId);

    if (dto.pinned !== undefined) {
      if (!CommunityPostsService.isStaffRole(membership.role)) {
        throw communityRefusal('COMMUNITY_PIN_STAFF_ONLY');
      }
      post.pinned = dto.pinned;
    }
    // An author must not be able to post a plain `post` and then PATCH it into
    // an `announcement` — see `assertKindAllowed` (BE-COM-16).
    CommunityPostsService.assertKindAllowed(dto.kind, membership.role);

    const saved = await this.applyPostFieldEdit(post, actorId, dto);
    return this.buildPostDTO(saved, actorId, membership.role);
  }

  /**
   * `PATCH /community-posts/:id`: the flat alias's own update, author-only,
   * body/kind/image only (see `UpdateFlatPostInput`'s doc comment for why
   * `pinned` isn't part of this shape). Shares `applyPostFieldEdit` with the
   * nested route above, and `assertPostCommunityOpenForEdit` runs the same
   * takedown, roster and archive checks the nested route gets through
   * `enforceBoardAct('editOnBoard')`, so an author a moderator removed or
   * banned from the community cannot rewrite the post here (SEC-39). There
   * is no pin authorization step on this route. `applyPostFieldEdit` itself still
   * enforces the author-only check on any actual field change.
   */
  async updateFlatPost(
    postId: string,
    actorId: string,
    dto: UpdateFlatPostInput,
  ): Promise<CommunityPostDTO> {
    const post = await this.loadPostByIdOr404(postId);
    const viewerRole = await this.assertPostCommunityOpenForEdit(
      post.communityId,
      actorId,
    );
    // Same announcement gate as the nested route (BE-COM-16). A GLOBAL post
    // (`communityId: null`) has no community to speak for, so there is no
    // staff voice to impersonate and the kind is left unchecked.
    if (dto.kind !== undefined && post.communityId) {
      CommunityPostsService.assertKindAllowed(dto.kind, viewerRole);
    }
    const saved = await this.applyPostFieldEdit(post, actorId, dto);
    return this.buildPostDTO(
      saved,
      actorId,
      CommunityPostsService.FLAT_VIEWER_ROLE,
    );
  }

  /**
   * DELETE /communities/:slug/posts/:id — soft tombstone. Author or owner/mod.
   *
   * TWO DIFFERENT ACTS SHARE THIS ROUTE, and telling them apart is what
   * PRD-147 is about.
   *
   * An AUTHOR deleting their own post is housekeeping. No reason is asked for,
   * nothing is written to the governance log and no notification is sent: the
   * only person who could be told is the person who just did it.
   *
   * A MODERATOR TAKEDOWN of somebody else's post is a governance decision, and
   * it used to look identical from the outside. The author found a tombstone
   * and could not tell whether they had broken a rule, which one, or that
   * anyone had decided anything about them at all. It now leaves an entry in
   * the community's own log and reaches the author with the moderator's own
   * words (`recordTakedown`).
   *
   * `assertAuthorOrOwnerMod` has already established that a non-author actor
   * is staff, so "the actor is not the author" is exactly "moderator takedown"
   * by the time the branch below runs. Nothing is inferred from the body: a
   * member cannot turn their own delete into a takedown by sending a reason,
   * and a moderator who sends none still leaves the record.
   *
   * D5: an author a moderator removed or banned may still delete their own
   * post here, as the flat route already lets them. The gate runs first
   * (`enforceBoardDelete`); a caller with no role is then admitted only as
   * the post's author, and the archive check still applies to them. Anyone
   * else off the roster hears the refusal the gate gives a caller with no
   * role, for an unknown post id and a real one alike (R3-05).
   */
  async deletePost(
    slug: string,
    postId: string,
    actorId: string,
    takedown?: RemoveCommunityPostDto,
  ): Promise<CommunityPostDTO> {
    const community = await this.loadCommunityOr404(slug);
    const deleter = await this.enforceBoardDelete(community, actorId);
    const post =
      deleter.role === null
        ? await this.loadOwnPostOffRoster(community, postId, actorId)
        : await this.loadPostOr404(community.id, postId);
    this.assertAuthorOrOwnerMod(post.authorId, deleter);

    // Read BEFORE `tombstonePost`, which sets it: re-deleting a post that is
    // already tombstoned is an idempotent no-op, and one decision must not
    // write two log entries and two notifications because a client retried.
    const wasAlreadyTombstoned = post.deletedAt != null;
    const dto = await this.tombstonePost(post, actorId, deleter.role);
    if (
      !wasAlreadyTombstoned &&
      post.authorId !== null &&
      post.authorId !== actorId
    ) {
      await this.recordTakedown({
        community,
        actorId,
        authorId: post.authorId,
        action: GovernanceLogAction.PostRemoved,
        postId: post.id,
        replyId: null,
        takedown,
      });
    }
    return dto;
  }

  // DELETE /community-posts/:id — the flat alias's own delete: author-only
  // (no owner/mod concept without a community). Shares `tombstonePost` with
  // the nested route above.
  async deleteFlatPost(
    postId: string,
    actorId: string,
  ): Promise<CommunityPostDTO> {
    const post = await this.loadPostByIdOr404(postId);
    const echoRole = await this.assertFlatDeleteAllowed(
      post.communityId,
      actorId,
    );
    this.assertAuthorOnly(post.authorId, actorId);
    return this.tombstonePost(post, actorId, echoRole);
  }

  // POST /communities/:slug/posts/:id/restore — clear the tombstone. Only the
  // actor who set it, or a community owner/mod (see `assertCanRestore`).
  // Restoring needs a role (SEC-39): an author off the roster may delete
  // their own post (D5) and may not bring it back. The gate runs before the
  // post is read (R3-05).
  async restorePost(
    slug: string,
    postId: string,
    actorId: string,
  ): Promise<CommunityPostDTO> {
    const community = await this.loadCommunityOr404(slug);
    const membership = await this.enforceBoardAct(
      'retractFromBoard',
      community,
      actorId,
    );
    const post = await this.loadPostOr404(community.id, postId);
    this.assertAuthorOrOwnerMod(post.authorId, membership);
    this.assertCanRestore(post.deletedById, actorId, membership.role);

    return this.restorePostCore(post, actorId, membership.role);
  }

  // POST /community-posts/:id/restore — the flat alias's own restore.
  //
  // This used to be `assertAuthorOnly` against a post loaded WITHOUT its
  // community, which made it the bypass for the nested route's moderation:
  // a community mod tombstoned a post through `/communities/:slug/posts/:id`
  // and its author cleared the tombstone here, roster unread (BE-COM-01). The
  // post's community is now resolved so the SAME `assertCanRestore` rule
  // applies on both routes: a moderator tombstone needs a moderator to lift.
  // The actor must also still hold a role there (`assertFlatRestoreAllowed`,
  // the nested route's `retractFromBoard` act), so an author a moderator
  // removed or banned cannot bring their own deleted post back (SEC-39).
  // A global post (`communityId: null`) has no roster, so the actor's role is
  // null and only "you set this tombstone" can authorize.
  async restoreFlatPost(
    postId: string,
    actorId: string,
  ): Promise<CommunityPostDTO> {
    const post = await this.loadPostByIdOr404(postId);
    const viewerRole = await this.assertFlatRestoreAllowed(
      post.communityId,
      actorId,
    );
    if (!CommunityPostsService.isStaffRole(viewerRole)) {
      this.assertAuthorOnly(post.authorId, actorId);
    }
    this.assertCanRestore(post.deletedById, actorId, viewerRole);
    return this.restorePostCore(
      post,
      actorId,
      viewerRole ?? CommunityPostsService.FLAT_VIEWER_ROLE,
    );
  }

  // GET /communities/:slug/posts/:id/history — revisions, newest-first.
  // Needs a role in the community (D5: an author off the roster may not read
  // the edit history), checked before the post is read (R3-05).
  async listPostHistory(
    slug: string,
    postId: string,
    actorId: string,
  ): Promise<CommunityPostHistoryResponse> {
    const community = await this.loadCommunityOr404(slug);
    const membership = await this.assertMember(community, actorId);
    const post = await this.loadPostOr404(community.id, postId);
    this.assertAuthorOrOwnerMod(post.authorId, membership);

    return this.postHistoryCore(post.id);
  }

  // GET /community-posts/:id/history — the flat alias's own history: a flat
  // post has no owner/mod either, so this is restricted to the author, unlike
  // the nested route's author-or-owner/mod. Shares `postHistoryCore`.
  // D5: for a post in a community the author must still hold a role there
  // (`assertFlatHistoryAllowed`), so an author a moderator removed or banned
  // no longer reads the edit history. A global post keeps author-only.
  async listFlatPostHistory(
    postId: string,
    actorId: string,
  ): Promise<CommunityPostHistoryResponse> {
    const post = await this.loadPostByIdOr404(postId);
    await this.assertFlatHistoryAllowed(post.communityId, actorId);
    this.assertAuthorOnly(post.authorId, actorId);
    return this.postHistoryCore(post.id);
  }

  // PATCH /communities/:slug/posts/:id/replies/:replyId — author-only text
  // edit. Snapshots the pre-edit text to `community_post_reply_edit`, stamps
  // editedAt. The gate runs before the post and reply are read (R3-05).
  async updateReply(
    slug: string,
    postId: string,
    replyId: string,
    actorId: string,
    text: string,
  ): Promise<CommunityReplyDTO> {
    const community = await this.loadCommunityOr404(slug);
    const membership = await this.enforceBoardAct(
      'editOnBoard',
      community,
      actorId,
    );
    const post = await this.loadPostOr404(community.id, postId);
    const reply = await this.loadReplyOr404(post.id, replyId);

    const saved = await this.applyReplyTextEdit(reply, actorId, text);
    return this.mapReply(saved, actorId, membership.role);
  }

  // PATCH /community-posts/:id/replies/:replyId: the flat alias's own reply
  // edit, author-only like the nested route. `assertPostCommunityOpenForEdit`
  // runs the nested route's takedown, roster and archive checks, so a removed
  // or banned author cannot rewrite the reply here (SEC-39). Shares
  // `applyReplyTextEdit`.
  async updateFlatReply(
    postId: string,
    replyId: string,
    actorId: string,
    text: string,
  ): Promise<CommunityReplyDTO> {
    const post = await this.loadPostByIdOr404(postId);
    await this.assertPostCommunityOpenForEdit(post.communityId, actorId);
    const reply = await this.loadReplyOr404(post.id, replyId);
    const saved = await this.applyReplyTextEdit(reply, actorId, text);
    return this.mapReply(
      saved,
      actorId,
      CommunityPostsService.FLAT_VIEWER_ROLE,
    );
  }

  /**
   * DELETE /communities/:slug/posts/:id/replies/:replyId — soft tombstone.
   *
   * The same two acts under one route as `deletePost`, and the same split: an
   * author clearing their own reply is told nothing and logged nowhere, a
   * moderator taking down somebody else's leaves a record and an explanation.
   * A reply takedown was exactly as silent as a post takedown, and being
   * silenced mid-conversation with no word about why is the same injury.
   *
   * D5, as in `deletePost`: an author a moderator removed or banned may
   * still delete their own reply. The gate runs first; a caller with no
   * role passes only as the reply's author, archive check included, and
   * anyone else off the roster hears the gate's no-role refusal whether or
   * not the post and reply exist (R3-05).
   */
  async deleteReply(
    slug: string,
    postId: string,
    replyId: string,
    actorId: string,
    takedown?: RemoveCommunityPostDto,
  ): Promise<CommunityReplyDTO> {
    const community = await this.loadCommunityOr404(slug);
    const deleter = await this.enforceBoardDelete(community, actorId);
    const { post, reply } =
      deleter.role === null
        ? await this.loadOwnReplyOffRoster(community, postId, replyId, actorId)
        : await this.loadPostAndReplyOr404(community.id, postId, replyId);
    this.assertAuthorOrOwnerMod(reply.authorId, deleter);

    // Read before the tombstone is stamped, for the reason `deletePost` gives.
    const wasAlreadyTombstoned = reply.deletedAt != null;
    const dto = await this.tombstoneReply(reply, actorId, deleter.role);
    if (
      !wasAlreadyTombstoned &&
      reply.authorId !== null &&
      reply.authorId !== actorId
    ) {
      await this.recordTakedown({
        community,
        actorId,
        authorId: reply.authorId,
        action: GovernanceLogAction.ReplyRemoved,
        postId: post.id,
        replyId: reply.id,
        takedown,
      });
    }
    return dto;
  }

  // DELETE /community-posts/:id/replies/:replyId — the flat alias's own
  // reply delete: author-only. Shares `tombstoneReply`.
  async deleteFlatReply(
    postId: string,
    replyId: string,
    actorId: string,
  ): Promise<CommunityReplyDTO> {
    const post = await this.loadPostByIdOr404(postId);
    const echoRole = await this.assertFlatDeleteAllowed(
      post.communityId,
      actorId,
    );
    const reply = await this.loadReplyOr404(post.id, replyId);
    this.assertAuthorOnly(reply.authorId, actorId);
    return this.tombstoneReply(reply, actorId, echoRole);
  }

  // POST /communities/:slug/posts/:id/replies/:replyId/restore — clear
  // tombstone. Restoring needs a role (SEC-39), the rule `restorePost`
  // states. The gate runs before the post and reply are read (R3-05).
  async restoreReply(
    slug: string,
    postId: string,
    replyId: string,
    actorId: string,
  ): Promise<CommunityReplyDTO> {
    const community = await this.loadCommunityOr404(slug);
    const membership = await this.enforceBoardAct(
      'retractFromBoard',
      community,
      actorId,
    );
    const post = await this.loadPostOr404(community.id, postId);
    const reply = await this.loadReplyOr404(post.id, replyId);
    this.assertAuthorOrOwnerMod(reply.authorId, membership);
    this.assertCanRestore(reply.deletedById, actorId, membership.role);

    return this.restoreReplyCore(reply, actorId, membership.role);
  }

  // POST /community-posts/:id/replies/:replyId/restore — the flat alias's own
  // reply restore. Same community resolution, roster check and
  // `assertCanRestore` rule as `restoreFlatPost` above, for the same reasons
  // (BE-COM-01, SEC-39).
  async restoreFlatReply(
    postId: string,
    replyId: string,
    actorId: string,
  ): Promise<CommunityReplyDTO> {
    const post = await this.loadPostByIdOr404(postId);
    const viewerRole = await this.assertFlatRestoreAllowed(
      post.communityId,
      actorId,
    );
    const reply = await this.loadReplyOr404(post.id, replyId);
    if (!CommunityPostsService.isStaffRole(viewerRole)) {
      this.assertAuthorOnly(reply.authorId, actorId);
    }
    this.assertCanRestore(reply.deletedById, actorId, viewerRole);
    return this.restoreReplyCore(
      reply,
      actorId,
      viewerRole ?? CommunityPostsService.FLAT_VIEWER_ROLE,
    );
  }

  // GET /communities/:slug/posts/:id/replies/:replyId/history —
  // newest-first. Needs a role in the community (D5), checked before the
  // post and reply are read (R3-05).
  async listReplyHistory(
    slug: string,
    postId: string,
    replyId: string,
    actorId: string,
  ): Promise<CommunityReplyHistoryResponse> {
    const community = await this.loadCommunityOr404(slug);
    const membership = await this.assertMember(community, actorId);
    const post = await this.loadPostOr404(community.id, postId);
    const reply = await this.loadReplyOr404(post.id, replyId);
    this.assertAuthorOrOwnerMod(reply.authorId, membership);

    return this.replyHistoryCore(replyId);
  }

  // GET /community-posts/:id/replies/:replyId/history — the flat alias's own
  // reply history: author-only (no owner/mod concept without a community).
  // Shares `replyHistoryCore`. D5, as in `listFlatPostHistory`: for a post in
  // a community the author must still hold a role there; a global post keeps
  // author-only.
  async listFlatReplyHistory(
    postId: string,
    replyId: string,
    actorId: string,
  ): Promise<CommunityReplyHistoryResponse> {
    const post = await this.loadPostByIdOr404(postId);
    await this.assertFlatHistoryAllowed(post.communityId, actorId);
    const reply = await this.loadReplyOr404(post.id, replyId);
    this.assertAuthorOnly(reply.authorId, actorId);
    return this.replyHistoryCore(replyId);
  }

  // GET /communities/:slug/reports — owner/mod-only queue of OPEN reports
  // whose subject resolves to a post or reply IN THIS COMMUNITY, or (TS-13) to
  // a photograph in the album of a gathering this community hosts. Resolution
  // mirrors `CommunityAutoFreezeService.resolveCommunity` and
  // `admin-communities/community-report-scope.ts`'s aggregation shape,
  // narrowed from admin-wide to one community and from totals to the actual
  // rows a moderator queue needs.
  //
  // THE READ HAS TO MATCH THE WRITE, EXACTLY. `ModerationService
  // .communityIdForReportSubject` decides which reports a community moderator
  // may action, and it answers for three subject types: `post`, `reply` and
  // `event_photo`. This predicate is the only permitted read that hands a
  // community moderator a report id, so anything that resolver attributes to
  // this community and this query does not is a report they may act on and
  // cannot find, and anything this query shows and that resolver does not
  // attribute here is a report they can see and will be refused. Change the
  // two together or neither.
  //
  // Each row carries the content it is about (excerpt, author, thread id where
  // there is one, moderation state) so a moderator reads what they are being
  // asked to judge before acting on it. Resolving that stays batched: whatever
  // the page size, this runs a fixed number of queries (reports, posts,
  // replies, photos, then authors, moderation states and the photos'
  // gatherings) rather than one lookup per report.
  //
  // The route lives on `CommunitiesController` (`GET /communities/:slug/reports`),
  // because a route's path is controller-prefix + method path and this
  // service's own `CommunityPostsController` is mounted at `/community-posts`.
  async listCommunityReports(
    slug: string,
    actorId: string,
  ): Promise<CommunityReportDTO[]> {
    const community = await this.loadCommunityOr404(slug);
    const viewerRole = await this.viewerRoleIn(community, actorId);
    await enforceCommunityAct('readBoardReports', {
      community,
      role: viewerRole,
    });

    // Joined, not an `IN (...)` list. This used to load every post id AND
    // every reply id of the community into Node and bind them as one
    // parameter list, which Postgres rejects past 65535 parameters — the same
    // failure `AdminCommunitiesService.loadReportScope` documents and was
    // rewritten to avoid (BE-COM-13). The uuid side is cast to text because
    // `reports.subject_id` is a varchar that carries slugs as well as uuids,
    // so casting IT to uuid would throw on a non-uuid row.
    const rows = await this.reports
      .createQueryBuilder('report')
      .where('report.status = :open', { open: ReportStatus.Open })
      .andWhere(
        `(
          (report.subject_type = :postType AND EXISTS (
            SELECT 1 FROM "community_posts" "__scoped_post"
            WHERE "__scoped_post"."id"::text = report.subject_id
              AND "__scoped_post"."community_id" = :communityId
          ))
          OR (report.subject_type = :replyType AND EXISTS (
            SELECT 1 FROM "community_post_replies" "__scoped_reply"
            JOIN "community_posts" "__scoped_reply_post"
              ON "__scoped_reply_post"."id" = "__scoped_reply"."post_id"
            WHERE "__scoped_reply"."id"::text = report.subject_id
              AND "__scoped_reply_post"."community_id" = :communityId
          ))
          OR (report.subject_type = :eventPhotoType AND EXISTS (
            SELECT 1 FROM "event_photos" "__scoped_photo"
            JOIN "events" "__scoped_photo_event"
              ON "__scoped_photo_event"."id" = "__scoped_photo"."event_id"
            WHERE "__scoped_photo"."id"::text = report.subject_id
              AND "__scoped_photo_event"."community_id" = :communityId
          ))
        )`,
        {
          postType: ReportSubjectType.Post,
          replyType: ReportSubjectType.Reply,
          // TS-13. The community has to be the GATHERING's own
          // (`events.community_id`), never one inferred from the uploader's
          // memberships, which would hand a photo report to a room that had
          // nothing to do with the event. The join to `events` is INNER and
          // the comparison is an equality, so a gathering that belongs to no
          // community (`community_id IS NULL`) matches nothing and its photos
          // stay platform-only. The failure this rules out is a photo with no
          // community turning up in EVERY community's queue at once.
          eventPhotoType: ReportSubjectType.EventPhoto,
          communityId: community.id,
        },
      )
      .orderBy('report.created_at', 'DESC')
      .take(DEFAULT_LIST_LIMIT)
      .getMany();

    return this.attachReportedContent(rows);
  }

  /**
   * Resolves a page of community reports to their content in a fixed number
   * of queries and maps the DTOs.
   *
   * The subject ids arriving here already passed the scoping predicate above,
   * so every one of them is a real uuid of a post or reply inside this
   * community, or of a photo in one of its gatherings' albums. The loads are
   * still unconditional `find`s on those ids: a row can be tombstoned or
   * moderation-hidden and must still reach the moderator, which is the whole
   * point of the queue. A row that has since disappeared entirely resolves to
   * `content: null` and the report itself is still listed.
   *
   * `event_photos` has no soft-delete column, so a photo the uploader or an
   * organizer took down is simply absent here and its report reads as
   * `content: null`, the same "the row it pointed at is gone" case a
   * hard-deleted post would produce.
   */
  private async attachReportedContent(
    rows: Report[],
  ): Promise<CommunityReportDTO[]> {
    if (!rows.length) return [];

    const postIds = [
      ...new Set(
        rows
          .filter((report) => report.subjectType === ReportSubjectType.Post)
          .map((report) => report.subjectId),
      ),
    ];
    const replyIds = [
      ...new Set(
        rows
          .filter((report) => report.subjectType === ReportSubjectType.Reply)
          .map((report) => report.subjectId),
      ),
    ];
    const photoIds = [
      ...new Set(
        rows
          .filter(
            (report) => report.subjectType === ReportSubjectType.EventPhoto,
          )
          .map((report) => report.subjectId),
      ),
    ];

    const [postRows, replyRows, photoRows] = await Promise.all([
      postIds.length
        ? this.posts.find({ where: { id: In(postIds) } })
        : Promise.resolve([]),
      replyIds.length
        ? this.replies.find({ where: { id: In(replyIds) } })
        : Promise.resolve([]),
      photoIds.length
        ? this.eventPhotos.find({ where: { id: In(photoIds) } })
        : Promise.resolve([]),
    ]);

    const postsById = new Map(postRows.map((post) => [post.id, post]));
    const repliesById = new Map(replyRows.map((reply) => [reply.id, reply]));
    const photosById = new Map(photoRows.map((photo) => [photo.id, photo]));

    // The gatherings ride in this second batch rather than a third round trip:
    // they depend only on the photo rows, which are already in hand, and the
    // authors/states lookups below do not depend on them.
    const gatheringIds = [...new Set(photoRows.map((photo) => photo.eventId))];
    const [authors, states, gatheringRows] = await Promise.all([
      new MemberLookup(this.profiles).byUserIds([
        ...new Set(
          nonNullIds([
            ...postRows.map((post) => post.authorId),
            ...replyRows.map((reply) => reply.authorId),
            // A photo's "author" is its uploader, `ON DELETE SET NULL`, so an
            // erased uploader drops out here exactly like an erased post
            // author does.
            ...photoRows.map((photo) => photo.uploaderId),
          ]),
        ),
      ]),
      this.reportModerationStatesFor(postIds, replyIds, photoIds),
      gatheringIds.length
        ? this.events.find({
            where: { id: In(gatheringIds) },
            select: { id: true, title: true, slug: true },
          })
        : Promise.resolve([]),
    ]);
    const gatheringsById = new Map(
      gatheringRows.map((gathering) => [gathering.id, gathering]),
    );

    const now = new Date();
    return rows.map((report) => {
      // Keyed by the report's OWN subject type: a post, a reply and a photo
      // are all addressed by uuid, so looking a subject id up in every map
      // would let one table answer for another.
      const isReply = report.subjectType === ReportSubjectType.Reply;
      const isPhoto = report.subjectType === ReportSubjectType.EventPhoto;
      const post =
        isReply || isPhoto ? null : (postsById.get(report.subjectId) ?? null);
      const reply = isReply
        ? (repliesById.get(report.subjectId) ?? null)
        : null;
      const photo = isPhoto ? (photosById.get(report.subjectId) ?? null) : null;
      const authorId = isPhoto
        ? (photo?.uploaderId ?? null)
        : isReply
          ? (reply?.authorId ?? null)
          : (post?.authorId ?? null);
      return toCommunityReportDTO(
        report,
        {
          post,
          reply,
          photo,
          gathering: photo ? (gatheringsById.get(photo.eventId) ?? null) : null,
          author: authorRefOf(authors, authorId),
          moderation:
            states.get(report.subjectId) ?? CommunityPostsService.VISIBLE,
        },
        now,
      );
    });
  }

  // Resolve a single reply's author and map it (with the actor's role) so the
  // returned DTO's flags are correct for the actor.
  private async mapReply(
    reply: CommunityPostReply,
    viewerId: string,
    viewerRole: RosterRole | null,
  ): Promise<CommunityReplyDTO> {
    const [authors, states, nameMarks] = await Promise.all([
      new MemberLookup(this.profiles).byUserIds(
        reply.authorId ? [reply.authorId] : [],
      ),
      this.contentModeration.statesForAnyType(
        CommunityPostsService.SUBJECT_TYPES,
        [reply.id],
      ),
      this.nameMarks.marksForPost(
        reply.postId,
        reply.authorId ? [reply.authorId] : [],
      ),
    ]);
    return toCommunityReply(
      reply,
      authorRefOf(authors, reply.authorId),
      viewerId,
      viewerRole,
      states.get(reply.id) ?? CommunityPostsService.VISIBLE,
      nameMarksFor(nameMarks, reply.authorId),
    );
  }

  // The gate runs before the post is read (R3-05), then the post-level
  // interaction check (`assertCanInteract`).
  async addReaction(
    slug: string,
    postId: string,
    userId: string,
    key: ReactionKey,
  ): Promise<CommunityPostDTO> {
    const community = await this.loadCommunityOr404(slug);
    const membership = await this.enforceBoardAct(
      'contributeToBoard',
      community,
      userId,
    );
    const post = await this.loadPostOr404(community.id, postId);
    await this.assertCanInteract(post, userId);

    // Idempotent per (post,user,key): `ON CONFLICT DO NOTHING` absorbs a
    // re-react (or a race between two concurrent ones) without a pre-check +
    // 23505 — mirrors `EventsService.addCohost`'s insert idiom.
    await this.reactions
      .createQueryBuilder()
      .insert()
      .into(CommunityPostReaction)
      .values({ postId: post.id, userId, key })
      .orIgnore()
      .execute();

    return this.buildPostDTO(post, userId, membership.role);
  }

  async removeReaction(
    slug: string,
    postId: string,
    userId: string,
    key: ReactionKey,
  ): Promise<CommunityPostDTO> {
    const community = await this.loadCommunityOr404(slug);
    // Archived, but NOT frozen. The two gates say different things. A freeze
    // halts new activity while moderators read reports, and taking your own
    // reaction back is not new activity, so this path has never been
    // freeze-gated. An archive closes the community's write side outright, and
    // a row written into an archived community is a row written into a room
    // that is over. The gate runs before the post is read (R3-05).
    const membership = await this.enforceBoardAct(
      'retractFromBoard',
      community,
      userId,
    );
    const post = await this.loadPostOr404(community.id, postId);
    // The echo below is the whole post DTO, so a member who may not interact
    // with the post (block either way, takedown, tombstone) gets the same 404
    // here that `addReaction` gives, and reads nothing through the echo.
    await this.assertCanInteract(post, userId);

    await this.reactions.delete({ postId: post.id, userId, key });

    return this.buildPostDTO(post, userId, membership.role);
  }

  // The gate runs before the post is read (R3-05), then the post-level
  // interaction check (`assertCanInteract`).
  async addReply(
    slug: string,
    postId: string,
    userId: string,
    text: string,
  ): Promise<CommunityReplyDTO> {
    const community = await this.loadCommunityOr404(slug);
    const membership = await this.enforceBoardAct(
      'contributeToBoard',
      community,
      userId,
    );
    const post = await this.loadPostOr404(community.id, postId);
    await this.assertCanInteract(post, userId);

    const saved = await this.replies.save(
      this.replies.create({ postId: post.id, authorId: userId, text }),
    );
    const replyPayload = {
      actorId: userId,
      source: 'community',
      communitySlug: slug,
      postId: post.id,
      replyId: saved.id,
      excerpt: truncateCharacters(excerptPlainText(text), 140),
    };
    const mentioned = await this.mentions.notify(text, userId, replyPayload);
    // Tell the post's author their post got a reply — unless the reply already
    // `@mentioned` them (they'd then get one notification, not two), or the
    // post's author account was erased (`post.authorId` null — no one to tell).
    if (post.authorId && !mentioned.has(post.authorId)) {
      await this.mentions.notifyPostReply(post.authorId, userId, replyPayload);
    }
    // A failure earlier in this method leaves the badge to the daily sweep.
    this.eventEmitter.emit(COMMUNITY_REPLY_CREATED, {
      communityId: community.id,
      authorId: userId,
      postId: post.id,
      replyId: saved.id,
    } satisfies CommunityReplyCreatedEvent);
    const [authors, nameMarks] = await Promise.all([
      new MemberLookup(this.profiles).byUserIds([userId]),
      this.nameMarks.marksFor(community.id, [userId]),
    ]);
    return toCommunityReply(
      saved,
      authors.get(userId) ?? null,
      userId,
      membership.role,
      undefined,
      nameMarksFor(nameMarks, userId),
    );
  }

  // GET /communities/:slug/posts/:id/replies?page= — every reply beyond the
  // bounded preview a post already embeds (`toPostDTOs`/`buildPostDTO` cap the
  // preview at `PAGE_SIZE`, oldest-first). `page=1` here is deliberately the
  // SAME window as that preview (same `PAGE_SIZE`, same `created_at ASC, id
  // ASC` order), so a "load more" click just requests `page=2` onward — no
  // separate cursor to keep in sync between the embedded preview and this
  // endpoint. Offset pagination (not keyset) is the right fit: this is a
  // single post's own reply thread, browsed forward-only and rarely deep —
  // see `nestjs-and-queries.md`'s keyset-vs-offset guidance.
  async listReplies(
    slug: string,
    postId: string,
    viewerId: string,
    page?: number,
  ): Promise<Paginated<CommunityReplyDTO>> {
    const community = await this.loadCommunityOr404(slug);
    // A gated community's replies are refused to a non-member, exactly like
    // `listPosts` above (404 on `private`, 403 on `request`/`invite`).
    // A public community lets a non-member read with a null role, so the
    // gate below is what keeps an ex-member (or any member of another
    // community) holding a post id out of a gated thread. Mirrors the sibling
    // read's gate.
    const viewerRole = await this.assertViewable(community, viewerId);
    const post = await this.loadPostOr404(community.id, postId);
    // The post-level gate `getPost` runs (SEC-115): a post that is a 404 on
    // its permalink is a 404 here too, so its thread cannot be read around
    // the block or the takedown. The per-reply filters below still apply.
    await this.assertPostReadable(post, viewerId, viewerRole);
    const viewerIsStaff = CommunityPostsService.isStaffRole(viewerRole);
    const normalizedPage = normalizePage(page);

    const qb = this.replies
      .createQueryBuilder('r')
      .where('r.post_id = :postId', { postId: post.id })
      .orderBy('r.created_at', 'ASC')
      .addOrderBy('r.id', 'ASC');
    // In-query (not post-query) so a page of `PAGE_SIZE` replies comes back
    // full instead of silently short — mirrors `listPosts`'s own use of
    // `excludeHidden` for exactly this reason.
    this.blockFilter.excludeHidden(qb, viewerId, '"r"."author_id"');
    // Same reasoning for moderator takedowns, and it matters MORE here than
    // for block/mute: this is OFFSET pagination, so filtering hidden replies
    // out AFTER the fixed-size fetch (as this used to) doesn't just under-fill
    // page N — page N+1's offset is computed from the RAW row order, so the
    // reply just past the hidden one would never be served on ANY page. A
    // staff viewer (owner/mod) still sees hidden-but-not-removed replies, so
    // this is skipped for them, mirroring `isStaffRole` everywhere else here.
    if (!viewerIsStaff) {
      this.contentModeration.excludeHidden(
        qb,
        CommunityPostsService.SUBJECT_TYPES,
        '"r"."id"',
      );
    }

    return paginate(qb, normalizedPage, async (rows) => {
      if (!rows.length) return [];
      // No post-fetch moderation filter here anymore — `excludeHidden` above
      // already means every fetched row is one this viewer may see, so
      // `total`/the page's offset math stay correct across pages.
      const states = await this.moderationStatesFor(
        [],
        rows.map((row) => row.id),
      );
      const authorIds = nonNullIds(rows.map((row) => row.authorId));
      const [authors, nameMarks] = await Promise.all([
        new MemberLookup(this.profiles).byUserIds(authorIds),
        this.nameMarks.marksFor(community.id, authorIds),
      ]);
      return rows.map((row) =>
        toCommunityReply(
          row,
          authorRefOf(authors, row.authorId),
          viewerId,
          viewerRole,
          states.get(row.id) ?? CommunityPostsService.VISIBLE,
          nameMarksFor(nameMarks, row.authorId),
        ),
      );
    });
  }

  // --- flat aliases (`POST /community-posts*` — see `CommunityPostsController`) ---
  //
  // These reuse the same `community_posts`/`community_post_reactions`/
  // `community_post_replies` store as the nested `/communities/:slug/posts*`
  // routes above, just addressed by post id instead of (slug, id). A post
  // created without a `communitySlug` gets `communityId: null` — a "global"
  // post, per `CommunityPost.communityId`'s doc comment.

  /**
   * `POST /community-posts` — create a post, optionally inside a community.
   * With `communitySlug`, this is exactly `createPost` (same 404-on-unknown-
   * slug + roster-member-only checks). Without one, it's a global post any
   * active member may create (guarded only by `ActiveMemberGuard` at the
   * controller) — there's no community roster to be a member of.
   */
  async createFlatPost(
    authorId: string,
    dto: CreateFlatPostInput,
  ): Promise<{ id: string }> {
    let communityId: string | null = null;
    if (dto.communitySlug) {
      const community = await this.loadCommunityOr404(dto.communitySlug);
      // The same board gate as `createPost`'s slug-scoped path and
      // `assertFlatWriteAllowed`, run on the community resolved here.
      await this.enforceBoardAct('contributeToBoard', community, authorId);
      communityId = community.id;
    }

    const saved = await this.posts.save(
      this.posts.create({
        communityId,
        authorId,
        body: dto.body,
        image: null,
        kind: PostKind.Post,
        pinned: false,
      }),
    );
    await this.mentions.notify(dto.body, authorId, {
      actorId: authorId,
      source: 'community',
      postId: saved.id,
      communitySlug: dto.communitySlug,
      excerpt: truncateCharacters(excerptPlainText(dto.body), 140),
    });
    return { id: saved.id };
  }

  /**
   * `POST /community-posts/:id/like` — idempotent like/unlike toggle over the
   * reserved `ReactionKey.Like` key (same `orIgnore` insert / `delete` idiom
   * as `addReaction`/`removeReaction`). For a community-scoped post, only a
   * roster member may like it (mirrors the nested reaction routes); a global
   * post (`communityId: null`) has no roster, so any active member may.
   */
  async likeFlatPost(
    postId: string,
    userId: string,
    liked: boolean,
  ): Promise<{ liked: boolean; likeCount: number }> {
    const post = await this.loadPostByIdOr404(postId);
    // Both directions, like the forum's vote toggle: the answer carries the
    // post's like count, which a member who may not interact with the post
    // must not read either.
    await this.assertCanInteract(post, userId);
    if (liked) {
      // Adding a reaction is new activity, so it takes the full archive +
      // freeze gate (BE-COM-02).
      await this.assertFlatWriteAllowed(post.communityId, userId);
    } else if (post.communityId) {
      // Taking your OWN reaction back is not new activity — the slug-scoped
      // `removeReaction` has never been freeze-gated either, so this stays
      // roster + archive rather than trapping a like inside a freeze. The
      // archive half is not optional: an archived community's write side is
      // shut, and `removeReaction` refuses for the same reason.
      const community = await this.loadCommunityByIdOr404(post.communityId);
      await this.enforceBoardAct('retractFromBoard', community, userId);
    }

    if (liked) {
      await this.reactions
        .createQueryBuilder()
        .insert()
        .into(CommunityPostReaction)
        .values({ postId: post.id, userId, key: ReactionKey.Like })
        .orIgnore()
        .execute();
    } else {
      await this.reactions.delete({
        postId: post.id,
        userId,
        key: ReactionKey.Like,
      });
    }

    const likeCount = await this.reactions.count({
      where: { postId: post.id, key: ReactionKey.Like },
    });
    return { liked, likeCount };
  }

  /**
   * `POST /community-posts/:id/replies` — reply to a post by id (same
   * membership rule as `likeFlatPost` above; reuses the same
   * `community_post_replies` insert as `addReply`).
   */
  async addFlatReply(
    postId: string,
    userId: string,
    text: string,
  ): Promise<{ id: string }> {
    const post = await this.loadPostByIdOr404(postId);
    await this.assertCanInteract(post, userId);
    const gate = await this.assertFlatWriteAllowed(post.communityId, userId);

    const saved = await this.replies.save(
      this.replies.create({ postId: post.id, authorId: userId, text }),
    );
    const community = gate?.community ?? null;
    const replyPayload = {
      actorId: userId,
      source: 'community',
      postId: post.id,
      replyId: saved.id,
      ...(community ? { communitySlug: community.slug } : {}),
      excerpt: truncateCharacters(excerptPlainText(text), 140),
    };
    const mentioned = await this.mentions.notify(text, userId, replyPayload);
    // A `null` post.authorId (erased author) has no one to notify — see the
    // same guard in `addReply` above.
    if (post.authorId && !mentioned.has(post.authorId)) {
      await this.mentions.notifyPostReply(post.authorId, userId, replyPayload);
    }
    if (community) {
      // A failure earlier in this method leaves the badge to the daily sweep.
      this.eventEmitter.emit(COMMUNITY_REPLY_CREATED, {
        communityId: community.id,
        authorId: userId,
        postId: post.id,
        replyId: saved.id,
      } satisfies CommunityReplyCreatedEvent);
    }
    return { id: saved.id };
  }

  // --- internals ---

  /**
   * The post-level read gate, shared by `getPost` and `listReplies` so the
   * two can never disagree about whether a post is reachable (SEC-115):
   *
   * - a blocked-either-way or muted author's post is a 404, matching the
   *   in-query `blockFilter.excludeHidden` the timeline runs;
   * - a moderator-hidden post is a 404 for a non-staff viewer, matching the
   *   `isWithheld` rule in `toPostDTOs`. A removed or author-deleted post
   *   still reads as a tombstone, so it passes here exactly as it passes
   *   `getPost`.
   */
  private async assertPostReadable(
    post: CommunityPost,
    viewerId: string,
    viewerRole: RosterRole | null,
  ): Promise<void> {
    const [hiddenAuthorIds, moderationStates] = await Promise.all([
      post.authorId
        ? this.blockFilter.hiddenUserIds(viewerId, [post.authorId])
        : Promise.resolve(new Set<string>()),
      this.moderationStatesFor([post.id], []),
    ]);
    if (post.authorId && hiddenAuthorIds.has(post.authorId)) {
      throw communityRefusal('COMMUNITY_POST_NOT_FOUND');
    }
    const moderation = moderationStates.get(post.id);
    const isWithheld =
      !!moderation &&
      moderation.hidden &&
      !moderation.removed &&
      !CommunityPostsService.isStaffRole(viewerRole);
    if (isWithheld) {
      throw communityRefusal('COMMUNITY_POST_NOT_FOUND');
    }
  }

  /**
   * Who may react to, like or reply to a post (SEC-114). Modelled on
   * `ForumPostsService.assertCanVote`, and run straight after the post is
   * loaded, so every refusal lands where a missing post's 404 lands:
   *
   * - a tombstoned post (author or moderator delete) takes no new activity;
   * - a post under a moderator hide or removal takes none either, from
   *   anybody, staff included, the same rule the forum applies;
   * - a block in either direction between the actor and the post's author
   *   is a hard severance, so neither side can reply under or react to the
   *   other's post. A mute is no bar: it only keeps content out of the
   *   muter's own lists.
   *
   * Every refusal is the exact `Post not found` a missing post gets, so a
   * blocked member cannot tell a block from a takedown or a deleted post.
   */
  private async assertCanInteract(
    post: CommunityPost,
    userId: string,
  ): Promise<void> {
    if (post.deletedAt) {
      throw communityRefusal('COMMUNITY_POST_NOT_FOUND');
    }
    const [isBlocked, moderationStates] = await Promise.all([
      post.authorId
        ? this.blockFilter.isBlockedEitherWay(userId, post.authorId)
        : Promise.resolve(false),
      this.moderationStatesFor([post.id], []),
    ]);
    if (isBlocked) {
      throw communityRefusal('COMMUNITY_POST_NOT_FOUND');
    }
    const moderation = moderationStates.get(post.id);
    if (moderation?.hidden || moderation?.removed) {
      throw communityRefusal('COMMUNITY_POST_NOT_FOUND');
    }
  }

  private async loadCommunityOr404(slug: string): Promise<Community> {
    const community = await this.communities.findOne({ where: { slug } });
    if (!community) {
      throw communityRefusal('COMMUNITY_NOT_FOUND');
    }
    return community;
  }

  private async loadPostOr404(
    communityId: string,
    postId: string,
  ): Promise<CommunityPost> {
    const post = await this.posts.findOne({
      where: { id: postId, communityId },
    });
    if (!post) {
      throw communityRefusal('COMMUNITY_POST_NOT_FOUND');
    }
    return post;
  }

  // Used by the flat by-id aliases above, which have no `slug` to scope the
  // lookup with (a global post has no community at all).
  private async loadPostByIdOr404(postId: string): Promise<CommunityPost> {
    const post = await this.posts.findOne({ where: { id: postId } });
    if (!post) {
      throw communityRefusal('COMMUNITY_POST_NOT_FOUND');
    }
    return post;
  }

  private async loadReplyOr404(
    postId: string,
    replyId: string,
  ): Promise<CommunityPostReply> {
    const reply = await this.replies.findOne({
      where: { id: replyId, postId },
    });
    if (!reply) {
      throw communityRefusal('COMMUNITY_REPLY_NOT_FOUND');
    }
    return reply;
  }

  /**
   * Diffs and persists a post's mutable `body`/`kind`/`image` (plus whatever
   * the caller already set directly on `post` before calling this — e.g.
   * `pinned`, for the nested route only), in one transaction alongside its
   * edit-history snapshot when the body actually changes. Shared by
   * `updatePost` (nested, community-scoped) and `updateFlatPost` (flat,
   * author-only) — the only difference between those two callers is what's
   * authorized BEFORE reaching here (pin-authorization for the nested route;
   * nothing extra for the flat one) and which fields the caller's DTO even
   * offers (`UpdateFlatPostInput` has no `pinned`). The author-only check for
   * an actual body/kind/image change is enforced HERE, identically for both
   * callers, since editing was already author-only even on the nested route.
   */
  private async applyPostFieldEdit(
    post: CommunityPost,
    actorId: string,
    dto: Pick<UpdatePostInput, 'body' | 'kind' | 'image'>,
  ): Promise<CommunityPost> {
    // Built if the body actually changes, then persisted alongside the post in
    // one transaction below — never as a separate write, or a failure would
    // record a "previous body" for an edit that never landed (phantom revision).
    let pendingEdit: CommunityPostEdit | null = null;
    // The post photo slot write: it records the copy made for this edit, if
    // any, so a failed write can remove it, and the photo the edit replaces,
    // so it can be retired after the write commits.
    const imageWrite = this.imageSlots.begin(actorId);
    if (
      dto.body !== undefined ||
      dto.kind !== undefined ||
      dto.image !== undefined
    ) {
      if (post.deletedAt) {
        throw communityRefusal('COMMUNITY_POST_NOT_FOUND');
      }
      if (post.authorId !== actorId) {
        throw communityRefusal('COMMUNITY_POST_EDIT_AUTHOR_ONLY');
      }
      if (dto.body !== undefined && dto.body !== post.body) {
        pendingEdit = this.postEdits.create({
          postId: post.id,
          previousBody: post.body,
          editorId: actorId,
        });
        post.body = dto.body;
        post.editedAt = new Date();
      }
      if (dto.kind !== undefined) post.kind = dto.kind;
      if (dto.image !== undefined) {
        // `''`/`null` both clear the image (matches the DTO doc). Only when the
        // value truly changes do we mark the old object for deletion.
        const nextImage = dto.image || null;
        if (nextImage !== post.image) {
          // The `community-post-photo` slot policy. SEC-160: ownership
          // first. ENG-746: then the same public photo rule as `createPost`.
          // Then a library photo of another kind is stored as a `work-image`
          // copy. The value the post already stores never reaches here (the
          // comparison above), so a resent photo is never copied again and a
          // post whose photo already fails to show can still be edited.
          post.image =
            (await imageWrite.accept(
              nextImage,
              [post.image],
              IMAGE_SLOT_POLICIES['community-post-photo'],
            )) ?? null;
        }
      }
    }

    // ENG-747: when the edit rolls back, the write discards the copy made for
    // it, so it never stays as an orphan with its crop row; the edit's own
    // error is what the caller gets.
    // Delete on replace, after commit and best effort: the superseded photo
    // is orphaned once the new value has committed. A non-key value
    // (external URL) is skipped; a storage failure never fails the edit.
    // SEC-160: a stored photo of another kind predates copy on write and is
    // the member's own library photo (an avatar, a story cover), which may
    // still show elsewhere, so it is left in place for the orphan sweep.
    // ENG-743: a photo of the post's own kind can be a library photo the
    // member also shows on another post, a forum post or a listing, so it is
    // deleted only when the reference check finds nothing else holding it
    // (and kept when that check cannot run).
    return imageWrite.commit(() =>
      this.posts.manager.transaction(async (manager) => {
        if (pendingEdit) {
          await manager.save(pendingEdit);
        }
        return manager.save(post);
      }),
    );
  }

  // Shared by `deletePost` (nested) and `deleteFlatPost` (flat) — the
  // authorization check happens in each caller BEFORE this runs; this is just
  // the idempotent tombstone + DTO echo.
  private async tombstonePost(
    post: CommunityPost,
    actorId: string,
    viewerRole: RosterRole | null,
  ): Promise<CommunityPostDTO> {
    if (!post.deletedAt) {
      post.deletedAt = new Date();
      // Stamped together with the marker: `assertCanRestore` reads this to
      // decide whether clearing the tombstone is the author undoing their own
      // delete or someone undoing a moderator's.
      post.deletedById = actorId;
      await this.posts.save(post);
    }
    return this.buildPostDTO(post, actorId, viewerRole);
  }

  // Shared by `restorePost` (nested) and `restoreFlatPost` (flat).
  private async restorePostCore(
    post: CommunityPost,
    actorId: string,
    viewerRole: RosterRole | null,
  ): Promise<CommunityPostDTO> {
    if (post.deletedAt) {
      post.deletedAt = null;
      // Cleared with the marker so a later delete/restore pair is judged on
      // its own actor, never a stale one.
      post.deletedById = null;
      await this.posts.save(post);
    }
    return this.buildPostDTO(post, actorId, viewerRole);
  }

  // Shared by `listPostHistory` (nested) and `listFlatPostHistory` (flat) —
  // both callers have already authorized the actor before calling this.
  private async postHistoryCore(
    postId: string,
  ): Promise<CommunityPostHistoryResponse> {
    const rows = await this.postEdits.find({
      where: { postId },
      order: { createdAt: 'DESC' },
    });
    const editorIds = [
      ...new Set(
        rows.map((row) => row.editorId).filter((id): id is string => !!id),
      ),
    ];
    const editors = await new MemberLookup(this.profiles).byUserIds(editorIds);

    return {
      revisions: rows.map((row) =>
        toCommunityPostHistoryEntry(
          row,
          row.editorId ? (editors.get(row.editorId) ?? null) : null,
        ),
      ),
    };
  }

  // Shared by `updateReply` (nested) and `updateFlatReply` (flat) — edit was
  // already author-only on the nested route, so this is the same check
  // either way.
  private async applyReplyTextEdit(
    reply: CommunityPostReply,
    actorId: string,
    text: string,
  ): Promise<CommunityPostReply> {
    if (reply.deletedAt) {
      throw communityRefusal('COMMUNITY_REPLY_NOT_FOUND');
    }
    if (reply.authorId !== actorId) {
      throw communityRefusal('COMMUNITY_REPLY_EDIT_AUTHOR_ONLY');
    }
    if (text !== reply.text) {
      await this.replyEdits.save(
        this.replyEdits.create({
          replyId: reply.id,
          previousText: reply.text,
          editorId: actorId,
        }),
      );
      reply.text = text;
      reply.editedAt = new Date();
      await this.replies.save(reply);
    }
    return reply;
  }

  // Shared by `deleteReply` (nested) and `deleteFlatReply` (flat).
  private async tombstoneReply(
    reply: CommunityPostReply,
    actorId: string,
    viewerRole: RosterRole | null,
  ): Promise<CommunityReplyDTO> {
    if (!reply.deletedAt) {
      reply.deletedAt = new Date();
      reply.deletedById = actorId;
      await this.replies.save(reply);
    }
    return this.mapReply(reply, actorId, viewerRole);
  }

  // Shared by `restoreReply` (nested) and `restoreFlatReply` (flat).
  private async restoreReplyCore(
    reply: CommunityPostReply,
    actorId: string,
    viewerRole: RosterRole | null,
  ): Promise<CommunityReplyDTO> {
    if (reply.deletedAt) {
      reply.deletedAt = null;
      reply.deletedById = null;
      await this.replies.save(reply);
    }
    return this.mapReply(reply, actorId, viewerRole);
  }

  // Shared by `listReplyHistory` (nested) and `listFlatReplyHistory` (flat) —
  // both callers have already authorized the actor before calling this.
  private async replyHistoryCore(
    replyId: string,
  ): Promise<CommunityReplyHistoryResponse> {
    const rows = await this.replyEdits.find({
      where: { replyId },
      order: { createdAt: 'DESC' },
    });
    const editorIds = [
      ...new Set(
        rows.map((row) => row.editorId).filter((id): id is string => !!id),
      ),
    ];
    const editors = await new MemberLookup(this.profiles).byUserIds(editorIds);

    return {
      revisions: rows.map((row) =>
        toCommunityReplyHistoryEntry(
          row,
          row.editorId ? (editors.get(row.editorId) ?? null) : null,
        ),
      ),
    };
  }

  /**
   * The caller's standing to act in a community: their effective role (see
   * `CommunityMembershipService.effectiveRole`). In a space that is the
   * higher of their own space role and the role inherited from parent staff,
   * and nothing at all without a parent roster row, so a leftover space row a
   * cascade missed writes nothing. Parent staff act here with no space row.
   */
  private async assertMember(
    community: Pick<Community, 'id' | 'parentId' | 'accessTier'>,
    userId: string,
  ): Promise<ActingMember> {
    const role = await this.viewerRoleIn(community, userId);
    const actingRole = await enforceCommunityAct('joinTheBoard', {
      community,
      role,
    });
    return { userId, role: actingRole };
  }

  /**
   * The board's write gate: the caller's effective role, then the act gate
   * (`community-act-gate.ts`) for one board act. An outsider of a `private`
   * community hears the same 404 an unknown slug answers (SEC-41), matching
   * the read gate (`assertViewable`).
   *
   * Acts that add to or edit the board (`contributeToBoard`, `editOnBoard`)
   * 404 a community a moderator has taken down, before the
   * roster refusal, so a non-staff caller hears exactly what the board's
   * reads answer and learns nothing about whether the community exists. The
   * community's own staff are exempt, the same posture the read gate and the
   * freeze take. The takedown read is the takedown half of
   * `assertCommunityInteriorReadable` on its own, made only when the act
   * needs it and the caller is not staff.
   *
   * Deletes, restores and taking back your own reaction use
   * `retractFromBoard`, which skips the takedown: a member may still retract
   * what they said in a community that was taken down. The nested deletes
   * reach that act through `enforceBoardDelete`, which also admits an author
   * off the roster (D5).
   */
  private async enforceBoardAct(
    act: Extract<
      CommunityAct,
      'contributeToBoard' | 'editOnBoard' | 'retractFromBoard'
    >,
    community: Pick<Community, 'id' | 'parentId' | 'slug' | 'accessTier'> &
      Partial<Pick<Community, 'archivedAt' | 'frozenAt'>>,
    userId: string,
  ): Promise<ActingMember> {
    const role = await this.viewerRoleIn(community, userId);
    const actingRole = await enforceCommunityAct(act, {
      community,
      role,
      isTakenDown: communityTakedownProbe(this.contentModeration, community),
    });
    return { userId, role: actingRole };
  }

  /**
   * The gate for the nested deletes (`deletePost`, `deleteReply`), D5: an
   * author a moderator removed or banned may still delete what they wrote.
   *
   * A caller holding a role runs the `retractFromBoard` act like every other
   * retract (roster, then archive), so staff and on-roster authors keep
   * their path. A caller with no role comes back with `role: null`, and the
   * delete then loads its row through `loadOwnPostOffRoster` or
   * `loadOwnReplyOffRoster`, which admit them only as its author.
   */
  private async enforceBoardDelete(
    community: Community,
    actorId: string,
  ): Promise<DeletingCaller> {
    const role = await this.viewerRoleIn(community, actorId);
    if (role === null) return { userId: actorId, role: null };
    const actingRole = await enforceCommunityAct('retractFromBoard', {
      community,
      role,
    });
    return { userId: actorId, role: actingRole };
  }

  /**
   * The refusal `retractFromBoard` gives a caller with no role: 404
   * `COMMUNITY_NOT_FOUND` on a `private` community (SEC-41), 403
   * `COMMUNITY_ROSTER_MEMBERSHIP_REQUIRED` on every other tier. An off-roster
   * delete that is not the author's own hears exactly this, for an unknown
   * id and a real one alike, so the answer never says whether the row exists
   * (R3-05).
   */
  private static offRosterDeleteRefusal(community: Community): HttpException {
    return communityActRefusal(
      'retractFromBoard',
      community.accessTier === AccessTier.Private
        ? 'privateOutsider'
        : 'noRole',
    );
  }

  /**
   * D5: the post an off-roster caller deletes through the nested route. It
   * must exist in this community and be theirs, or the gate's no-role
   * refusal answers. Then the archive check still applies (409
   * `COMMUNITY_ARCHIVED`), the order the gate itself runs.
   */
  private async loadOwnPostOffRoster(
    community: Community,
    postId: string,
    actorId: string,
  ): Promise<CommunityPost> {
    const post = await this.posts.findOne({
      where: { id: postId, communityId: community.id },
    });
    if (!post || post.authorId !== actorId) {
      throw CommunityPostsService.offRosterDeleteRefusal(community);
    }
    this.assertNotArchived(community);
    return post;
  }

  /**
   * D5: the reply an off-roster caller deletes through the nested route,
   * with its post. Same rule as `loadOwnPostOffRoster`: the post must be in
   * this community and the reply under it must be theirs, or the gate's
   * no-role refusal answers; then the archive check.
   */
  private async loadOwnReplyOffRoster(
    community: Community,
    postId: string,
    replyId: string,
    actorId: string,
  ): Promise<{ post: CommunityPost; reply: CommunityPostReply }> {
    const post = await this.posts.findOne({
      where: { id: postId, communityId: community.id },
    });
    const reply = post
      ? await this.replies.findOne({ where: { id: replyId, postId: post.id } })
      : null;
    if (!post || !reply || reply.authorId !== actorId) {
      throw CommunityPostsService.offRosterDeleteRefusal(community);
    }
    this.assertNotArchived(community);
    return { post, reply };
  }

  // The post and its reply for a caller the gate already admitted, each a
  // 404 when missing.
  private async loadPostAndReplyOr404(
    communityId: string,
    postId: string,
    replyId: string,
  ): Promise<{ post: CommunityPost; reply: CommunityPostReply }> {
    const post = await this.loadPostOr404(communityId, postId);
    const reply = await this.loadReplyOr404(post.id, replyId);
    return { post, reply };
  }

  /**
   * The community check for the flat (`/community-posts*`) history reads,
   * D5: for a post in a community the caller must hold a role there (the
   * `joinTheBoard` act through `assertMember`: 404 `COMMUNITY_NOT_FOUND` for
   * an outsider of a `private` community, 403
   * `COMMUNITY_ROSTER_MEMBERSHIP_REQUIRED` elsewhere), so an author a
   * moderator removed or banned no longer reads the edit history. The author
   * check runs after it, in the caller.
   *
   * A GLOBAL post (`communityId: null`) has no roster, so this is a no-op
   * and the history stays author-only.
   */
  private async assertFlatHistoryAllowed(
    communityId: string | null,
    actorId: string,
  ): Promise<void> {
    if (!communityId) return;
    const community = await this.loadCommunityByIdOr404(communityId);
    await this.assertMember(community, actorId);
  }

  /**
   * The gate for the flat (`/community-posts*`) post and reply EDITS: the
   * same takedown, roster and archive checks, in the same order, as the
   * nested `updatePost` / `updateReply` (the `editOnBoard` act). Returns the
   * author's effective role in the post's
   * community so the caller needs no second lookup.
   *
   * This gate used to skip the roster: the edits are author-scoped, so it
   * read the role for the takedown exemption and stopped there. A member a
   * moderator removed or banned (a ban takes the roster row) kept editing
   * their still-visible posts and replies through these aliases, and could
   * rewrite one into harassment of the moderator who banned them (SEC-39).
   * The freeze stays off this path on both routes: a freeze halts new
   * activity and leaves edits to existing content open (`editOnBoard` has no
   * frozen rule).
   *
   * A GLOBAL post (`communityId: null`) belongs to no community, so this is a
   * no-op returning null for one.
   */
  private async assertPostCommunityOpenForEdit(
    communityId: string | null,
    actorId: string,
  ): Promise<RosterRole | null> {
    if (!communityId) return null;
    const community = await this.loadCommunityByIdOr404(communityId);
    const membership = await this.enforceBoardAct(
      'editOnBoard',
      community,
      actorId,
    );
    return membership.role;
  }

  /**
   * The gate for the flat (`/community-posts*`) post and reply RESTORES: the
   * same roster and archive checks, in the same order, as the nested
   * `restorePost` / `restoreReply` (the `retractFromBoard` act).
   * Returns the actor's effective role so the caller can apply the staff
   * branch and `assertCanRestore` without a second lookup.
   *
   * The roster half closes SEC-39: these aliases used to read the role and
   * fall back to the author check when there was none, so a member a
   * moderator removed or banned could bring their own deleted post or reply
   * back. Community staff hold a role, so their moderation restores pass.
   *
   * A GLOBAL post (`communityId: null`) has no roster, so this is a no-op
   * returning null and only "you set this tombstone" can authorize.
   */
  private async assertFlatRestoreAllowed(
    communityId: string | null,
    actorId: string,
  ): Promise<RosterRole | null> {
    if (!communityId) return null;
    const community = await this.loadCommunityByIdOr404(communityId);
    const membership = await this.enforceBoardAct(
      'retractFromBoard',
      community,
      actorId,
    );
    return membership.role;
  }

  /**
   * The community gate every flat (`/community-posts*`) WRITE runs, for a post
   * that belongs to a community: the takedown check, roster membership, the
   * archive check and the freeze check, the same four the slug-scoped routes
   * apply (the `contributeToBoard` act carries all four). The flat
   * aliases previously ran `assertMember` only, so a frozen community
   * (including one auto-frozen over an outing/doxxing report) still took new
   * posts, replies and reactions through `POST /community-posts*`, which is
   * exactly what a freeze exists to stop (BE-COM-02).
   *
   * A global post (`communityId: null`) has no community to be frozen, so this
   * is a no-op returning `null`.
   */
  private async assertFlatWriteAllowed(
    communityId: string | null,
    userId: string,
  ): Promise<{ community: Community; membership: ActingMember } | null> {
    if (!communityId) return null;
    const community = await this.loadCommunityByIdOr404(communityId);
    const membership = await this.enforceBoardAct(
      'contributeToBoard',
      community,
      userId,
    );
    return { community, membership };
  }

  /**
   * The archive gate for the flat (`/community-posts*`) delete aliases, which
   * are author-scoped and carry no membership check of their own. The flat
   * edits and restores run `assertPostCommunityOpenForEdit` and
   * `assertFlatRestoreAllowed`, which carry the archive check with the
   * roster one.
   *
   * Returns the role the delete's echoed DTO is built with, so its
   * `canViewHistory` and `canRestore` flags tell the truth: the caller's
   * effective role in the post's community, or null for an author a
   * moderator removed or banned (the server refuses them both there, D5 and
   * SEC-39). A GLOBAL post (`communityId: null`) belongs to no community, can
   * never be archived and has no roster, so it returns `FLAT_VIEWER_ROLE`.
   */
  private async assertFlatDeleteAllowed(
    communityId: string | null,
    actorId: string,
  ): Promise<RosterRole | null> {
    if (!communityId) return CommunityPostsService.FLAT_VIEWER_ROLE;
    const community = await this.loadCommunityByIdOr404(communityId);
    this.assertNotArchived(community);
    return this.viewerRoleIn(community, actorId);
  }

  // The by-id counterpart of `loadCommunityOr404`, for the flat
  // (`/community-posts*`) paths, which hold a post's `communityId` rather than
  // a slug.
  private async loadCommunityByIdOr404(
    communityId: string,
  ): Promise<Community> {
    const community = await this.communities.findOne({
      where: { id: communityId },
    });
    if (!community) {
      throw communityRefusal('COMMUNITY_NOT_FOUND');
    }
    return community;
  }

  /**
   * An archived community's write side is SHUT, for everyone including its own
   * owner and moderators (see `Community.archivedAt`). Nothing may be posted,
   * replied to, reacted to, edited, deleted or restored inside it. Reading a
   * closed room's history is what archiving leaves; adding to it, or quietly
   * editing it afterwards, is what archiving takes away.
   *
   * THIS USED TO BE HALF-APPLIED. The gate was on the flat
   * (`/community-posts*`) paths only, and the note here claimed the nested
   * slug-scoped routes reached it through `CommunitiesService.getBySlug`'s own
   * archived filter. They never did: `CommunityPostsService` resolves the
   * community itself through `loadCommunityOr404`, a plain `findOne` by slug
   * with no archived predicate, and the controller hands it the slug directly
   * without going through `getBySlug` at all. So `POST /communities/:slug/
   * posts` and every one of its siblings kept writing into archived
   * communities. Every nested write path now runs this check, most of them
   * through the board acts' archive rule (`enforceBoardAct`).
   *
   * PRD-143 RAISED THE STAKES on that. `getBySlug` now deliberately serves an
   * archived community to its whole roster, so the app's own screens reach
   * these routes rather than a member having to call them by hand. The gate
   * has to live here, on the server, because a route is directly callable
   * whatever the UI chooses to render.
   *
   * READS STAY OPEN, and that is the point rather than an oversight.
   * `listPosts` and `getPost` gate on `assertViewable`, which refuses only
   * viewers off the roster, so an archived community's roster keeps reading
   * everything that was said there. "Read-only" is a promise with two halves
   * and this is the other one.
   *
   * AN AUTHOR DELETING THEIR OWN POST IS ALSO REFUSED. This one is a judgment
   * call, so: an archive is a frozen record, and a record somebody can still
   * quietly subtract from afterwards is not one. The community's members read
   * back a conversation that happened, not the version of it its participants
   * would prefer with hindsight. A member who wants their words gone from an
   * archived community has the account-erasure path, which is the deliberate,
   * whole-account act that this deserves to be rather than a one-tap edit to
   * shared history.
   */
  private assertNotArchived(community: Community): void {
    if (community.archivedAt != null) {
      throw communityRefusal('COMMUNITY_ARCHIVED');
    }
  }

  // The viewer's effective role in a community, or null if they hold none.
  // Used to compute the DTO's delete/restore/history flags for feed reads,
  // where the viewer may be a non-member on a non-private tier. In a space,
  // parent staff inherit a role here with no space roster row.
  private async viewerRoleIn(
    community: Pick<Community, 'id' | 'parentId'>,
    userId: string,
  ): Promise<RosterRole | null> {
    return this.communityMembership.effectiveRole(community, userId);
  }

  // Delete / restore / history authz: the author, or the community's owner/mod.
  // (Editing stays author-only and is checked inline, NOT here.)
  private assertAuthorOrOwnerMod(
    // Nullable since `FixCommunityOwnerAuthorErasureCascades1789900000000`: a
    // `null` authorId means the original author's account was erased. It can
    // never equal a live `membership.userId`, so `isAuthor` naturally resolves
    // to false — an erased-author post/reply is manageable by owner/mod only,
    // never "the author" (there isn't one to match).
    authorId: string | null,
    // A `DeletingCaller` with `role: null` is an author off the roster on a
    // nested delete (D5); with no role it passes as the author alone.
    membership: DeletingCaller,
  ): void {
    const isAuthor = authorId === membership.userId;
    const isOwnerMod = CommunityPostsService.isStaffRole(membership.role);
    if (!isAuthor && !isOwnerMod) {
      throw communityRefusal('COMMUNITY_POST_AUTHOR_OR_STAFF_ONLY');
    }
  }

  /**
   * `PostKind.Announcement` reads as the community's official voice, so only
   * its owner/mod may publish one — on create AND on edit (an author could
   * otherwise post a plain `post` and immediately PATCH it to
   * `announcement`). `pinned` was previously the only staff-gated field, which
   * left members able to publish posts styled as staff announcements inside a
   * community: an impersonation vector (BE-COM-16).
   *
   * `undefined` means "unchanged"/"default" and is always allowed;
   * `PostKind.Post` is always allowed, including a staff member downgrading
   * their own announcement back to an ordinary post.
   */
  private static assertKindAllowed(
    kind: PostKind | undefined,
    viewerRole: RosterRole | null,
  ): void {
    if (kind !== PostKind.Announcement) return;
    if (!CommunityPostsService.isStaffRole(viewerRole)) {
      throw communityRefusal('COMMUNITY_ANNOUNCEMENT_STAFF_ONLY');
    }
  }

  /**
   * Best-effort roster fan-out for a newly created community post.
   *
   * Who hears what is the member's own per-community `notificationLevel`
   * (`community_members.notification_level`):
   *   - `all`: `community_new_post` for every post, `community_announcement`
   *     for an announcement (one notification per post either way, never both)
   *   - `announcements`: only `community_announcement`
   *   - `mentions` / `muted`: nothing from here. A member on `mentions` still
   *     gets named-in-the-post notifications through
   *     `MentionNotificationService`, which this method does not touch.
   * The author never notifies themselves.
   *
   * ONE query selects the recipients: a `user_id` projection over
   * `community_members` filtered by community, level and "not the author", so
   * a roster of any size costs a single indexed read rather than a lookup per
   * member. The write side is then chunked through
   * `NotificationsService.createForRecipients` (see `POST_NOTIFY_CHUNK_SIZE`),
   * which is itself batched: one multi-row INSERT per chunk, with the
   * block/mute and per-category preference filters applied in two more batched
   * queries. There is no per-member create anywhere on this path.
   *
   * Wrapped in its own try/catch and awaited only for ordering: a notification
   * failure must never fail or roll back the post, which is already committed
   * by the time this runs.
   */
  private async notifyRosterOfPost(
    community: Community,
    post: CommunityPost,
    authorId: string,
    isAnnouncement: boolean,
  ): Promise<void> {
    try {
      const levels = isAnnouncement
        ? LEVELS_WANTING_ANNOUNCEMENTS
        : LEVELS_WANTING_EVERY_POST;
      const rosterRows = await this.members.find({
        where: {
          communityId: community.id,
          notificationLevel: In([...levels]),
          userId: Not(authorId),
        },
        select: { userId: true },
        order: { joinedAt: 'ASC' },
        take: POST_NOTIFY_MAX_RECIPIENTS,
      });
      const recipientIds = rosterRows.map((row) => row.userId);
      if (!recipientIds.length) return;

      const type = isAnnouncement
        ? NotificationType.CommunityAnnouncement
        : NotificationType.CommunityNewPost;
      const payload = {
        actorId: authorId,
        source: 'community',
        communitySlug: community.slug,
        communityName: community.name,
        postId: post.id,
        excerpt: truncateCharacters(excerptPlainText(post.body), 140),
      };

      for (
        let offset = 0;
        offset < recipientIds.length;
        offset += POST_NOTIFY_CHUNK_SIZE
      ) {
        await this.notifications.createForRecipients(
          recipientIds.slice(offset, offset + POST_NOTIFY_CHUNK_SIZE),
          type,
          payload,
          authorId,
        );
      }
    } catch (error) {
      // Intentionally swallowed: the post already committed, and a bell that
      // did not ring is never worth losing a member's post over.
      this.logger.warn(
        `Community post fan-out failed for ${community.slug}/${post.id}: ${String(error)}`,
      );
    }
  }

  /**
   * Everything a MODERATOR TAKEDOWN of a member's post or reply leaves behind
   * (PRD-147): one entry in the community's own governance log, and one
   * notification to the author carrying the moderator's reasons.
   *
   * Called only from `deletePost`/`deleteReply`, and only on the branch where
   * the actor is not the author. A member deleting their own words reaches
   * none of this.
   *
   * THE REASON IS WRITTEN FOR THE MEMBER. `reason` is modelled on
   * `CommunityBan.reason`, the other moderator-authored note this platform
   * sends to the person it is about: same 500-character ceiling, same posture,
   * and it is forwarded to them verbatim. `internalNote` is the opposite half
   * of the pair `CommunityJoinRequest` already draws between `declineReason`
   * and `internalNote`: it goes to the governance log, which is
   * owner/co-owner/mod only, and it appears in NO member-facing payload. The
   * removed content's own body appears in neither: the author does not need
   * their own words quoted back, and no member-authored content reaches a bell
   * anywhere on this platform.
   *
   * Both are stripped to plain text at this write boundary
   * (`toStoredPlainTextOrNull`), which is where this repo strips markup rather
   * than at every render site.
   *
   * THE CITED RULE goes through `resolveRuleSnapshot`, the same helper a ban's
   * citation uses, so the index, the rules version and the rule's exact
   * wording are snapshotted together. `Community.rulesVersion` moves whenever
   * an owner edits the rules, so an index on its own would come to point at a
   * different rule than the one the moderator meant. An index outside the
   * current rules resolves to null and is simply dropped: a citation pointing
   * at a rule that does not exist is worse than none.
   *
   * NO ACTOR TRAVELS TO THE MEMBER, in the payload or as `create`'s block/mute
   * argument. See `NotificationType.CommunityPostRemoved`'s docstring for both
   * halves of that decision; the short of it is that the bell must not name
   * the moderator, and a member's block of that moderator must not be able to
   * swallow the one message explaining what happened to them. The governance
   * log records who acted, for the people entitled to know.
   *
   * THE DEEP LINK differs by subject, and both targets render for a recipient
   * who is still on the roster (a takedown is not a removal). A removed POST
   * carries no `postId`, so `sourceHrefFromPayload` falls through to the
   * community page: the post itself is a blank tombstone, and the community is
   * where the cited house rule can be read. A removed REPLY carries the
   * `postId` of the thread it sat in, which still stands and is the context
   * the member needs.
   *
   * BEST EFFORT, in two independent try/catch blocks. The tombstone has
   * already committed by the time this runs, so neither a failed log write nor
   * a failed notification may surface to the moderator as a failed takedown,
   * and one failing must not suppress the other.
   */
  private async recordTakedown(input: {
    community: Community;
    actorId: string;
    authorId: string;
    action: GovernanceLogAction;
    postId: string;
    replyId: string | null;
    takedown?: RemoveCommunityPostDto;
  }): Promise<void> {
    const { community, actorId, authorId, action, postId, replyId } = input;
    const reason = toStoredPlainTextOrNull(input.takedown?.reason);
    const internalNote = toStoredPlainTextOrNull(input.takedown?.internalNote);
    const rule = resolveRuleSnapshot(
      community.rules,
      community.rulesVersion,
      input.takedown?.ruleIndex,
    );

    try {
      await this.governanceLog.log({
        communityId: community.id,
        actorUserId: actorId,
        action,
        targetUserId: authorId,
        metadata: {
          postId,
          ...(replyId ? { replyId } : {}),
          ...(reason ? { reason } : {}),
          ...(internalNote ? { internalNote } : {}),
          ...(rule
            ? {
                ruleIndex: rule.ruleIndex,
                ruleVersion: rule.ruleVersion,
                ruleText: rule.ruleText,
              }
            : {}),
        },
      });
    } catch (error) {
      this.logger.warn(
        `Takedown of ${replyId ?? postId} in ${community.slug} committed, but the governance log entry could not be written: ${String(error)}`,
      );
    }

    try {
      await this.notifications.create(
        authorId,
        NotificationType.CommunityPostRemoved,
        {
          source: 'community',
          communitySlug: community.slug,
          communityName: community.name,
          // What was taken down, as a closed two-value vocabulary the client
          // branches its copy on. One notification type covers both, the way
          // `admin_queue_item` covers every queue.
          subject: replyId ? 'reply' : 'post',
          // Only a REPLY takedown deep-links to the thread. See the docstring.
          ...(replyId ? { postId } : {}),
          reason,
          ruleIndex: rule?.ruleIndex ?? null,
          ruleVersion: rule?.ruleVersion ?? null,
          ruleText: rule?.ruleText ?? null,
        },
      );
    } catch (error) {
      this.logger.warn(
        `Takedown of ${replyId ?? postId} in ${community.slug} committed, but the author could not be notified: ${String(error)}`,
      );
    }
  }

  /**
   * Restore authz, on top of whichever delete-tier check the caller already
   * ran (`assertAuthorOrOwnerMod` on the nested routes, `assertAuthorOnly` on
   * the flat ones).
   *
   * The rule: a tombstone may only be cleared by the actor who SET it, or by
   * the community's owner/mod. Before `deleted_by_id` existed, delete and
   * restore shared one author-OR-owner/mod check, so the author of a post a
   * community moderator had removed simply undid the removal — community
   * moderation via the delete button was cosmetic (BE-COM-01).
   *
   * `deletedById === null` is the LEGACY case: a tombstone written before
   * `AddContentTombstoneActor1793520000000`, or a row that isn't tombstoned at
   * all (restore is then a no-op anyway). There is no actor to compare
   * against, so it falls through to the caller's own author-or-staff check
   * rather than locking legacy content out of restore entirely.
   */
  private assertCanRestore(
    deletedById: string | null,
    actorId: string,
    viewerRole: RosterRole | null,
  ): void {
    if (CommunityPostsService.isStaffRole(viewerRole)) return;
    if (deletedById === null) return;
    if (deletedById !== actorId) {
      throw communityRefusal('COMMUNITY_RESTORE_STAFF_ONLY');
    }
  }

  // Flat (`/community-posts*`) delete/restore/history authz: author-only.
  // There's no community here, so there's no owner/mod concept to fall back
  // to — unlike `assertAuthorOrOwnerMod`'s nested-route counterpart, a
  // non-author is rejected outright, even a platform moderator (moderator
  // takedown of a flat post goes through `src/moderation`'s
  // `hide_content`/`remove_content`, not this author-facing path). Same
  // null-safe comparison as above: a `null` authorId (erased author) can
  // never equal a live `actorId`.
  private assertAuthorOnly(authorId: string | null, actorId: string): void {
    if (authorId !== actorId) {
      throw communityRefusal('COMMUNITY_POST_AUTHOR_ONLY');
    }
  }

  // THE GATE for reading a board, drawn exactly where
  // `CommunitiesService.getBySlug` draws all four of its own gates, so both
  // paths enforce one and the same rule:
  //
  // 1. A moderator takedown (hidden or removed) closes the board to everyone
  //    but the community's own staff.
  // 2. An archive closes it to everyone off the roster (PRD-143): the
  //    archive notification every member receives deep-links straight back
  //    into a board that promises to stay readable, post history and all.
  // 3. A space whose parent is gone, archived or itself taken down closes to
  //    everyone with no effective role in the space.
  // 4. THE TIER GATE. Every tier but `public` closes its board to anyone off
  //    the roster: post bodies, images, author `MemberRef`s, reactions and
  //    replies are all interior, and a gated community's interior is what
  //    the gate is for. The refusal differs by tier because the secret
  //    differs. `private` answers 404 `Community not found`, since there its
  //    very existence is the secret. `request` and `invite` answer 403
  //    `membersOnlyException()`, since both are listed in discover and
  //    already carry their tier on their card: the card already shows that
  //    they exist, so the contents are what stay closed, and pretending the
  //    community is absent would be a pretence the client already knows
  //    through. The client turns that 403
  //    into the gate card (`GET /communities/:slug/gate`). `public` needs no
  //    roster row, deliberately: an open community's board is readable by
  //    any signed-in viewer.
  //
  // Gates 1-3 live in `assertCommunityInteriorReadable` (ENG-426), shared
  // with the roster read in `CommunitiesService.roster`, so
  // takedown/archive/parent closures never drift from `getBySlug`'s own.
  // Mutating actions
  // (`createPost`/`addReaction`/`addReply`/pin) still require a roster row on
  // every tier, this tier included, and are gated on their own paths.
  //
  // Returns the viewer's effective role (null for a non-member reading a
  // public board), so the read paths need no second roster lookup. In a
  // space, parent staff pass through an inherited role, and a leftover space
  // row without the parent row counts as no row at all.
  private async assertViewable(
    community: Community,
    viewerId: string,
  ): Promise<RosterRole | null> {
    const viewerRole = await this.viewerRoleIn(community, viewerId);
    await assertCommunityInteriorReadable({
      community,
      viewerRole,
      communities: this.communities,
      contentModeration: this.contentModeration,
    });
    if (!isGatedTier(community.accessTier)) return viewerRole;
    if (viewerRole !== null) return viewerRole;
    if (community.accessTier === AccessTier.Private) {
      throw communityRefusal('COMMUNITY_NOT_FOUND');
    }
    throw membersOnlyException();
  }

  // States for a page of posts + their replies, keyed by row id. One query for
  // the whole set (post ids and reply ids never collide — both are uuids).
  private async moderationStatesFor(
    postIds: string[],
    replyIds: string[],
  ): Promise<Map<string, ContentModerationState>> {
    return this.contentModeration.statesForAnyType(
      CommunityPostsService.SUBJECT_TYPES,
      [...postIds, ...replyIds],
    );
  }

  // The same lookup for the moderation queue, which also carries gathering
  // photos. ONE query for the whole page rather than a second call for the
  // photo ids: `statesForAnyType` already spans several subject types and
  // takes the strongest state per subject id, and post, reply and photo ids
  // are uuids from disjoint tables, so nothing can collide.
  private async reportModerationStatesFor(
    postIds: string[],
    replyIds: string[],
    photoIds: string[],
  ): Promise<Map<string, ContentModerationState>> {
    return this.contentModeration.statesForAnyType(
      CommunityPostsService.REPORT_SUBJECT_TYPES,
      [...postIds, ...replyIds, ...photoIds],
    );
  }

  /**
   * Bounded, batched reply preview for a page of posts: at most `limit`
   * replies per post (oldest-first, matching `listReplies`'s own window),
   * resolved in ONE query for the whole page via a `ROW_NUMBER() OVER
   * (PARTITION BY post_id ...)` top-N-per-group — not `limit` separate
   * per-post queries, which would reintroduce the N+1 shape this file
   * otherwise avoids (see `nestjs-and-queries.md` rule 1). This is the fix for
   * the structural gap this service used to have: a post's `replies` used to
   * be `this.replies.find({ where: { postId } })` with no LIMIT at all — a
   * viral post's entire reply history rode along on every feed page it
   * appeared on. Blocked (either way) / muted authors are excluded IN-QUERY
   * (mirrors `listPosts`'s use of `excludeHidden`), so a post's preview fills
   * with `limit` visible replies instead of coming back short.
   *
   * `excludeModerationHidden` is opt-in (not folded in unconditionally) so
   * `buildPostDTO`'s mutation echo can keep its deliberate, pre-existing
   * choice to show the acting viewer every reply regardless of moderation
   * state, while `toPostDTOs`'s feed listing (which DOES need to withhold
   * hidden replies from non-staff) can ask for it. Pass `true` only when the
   * caller is about to withhold hidden rows anyway — mirrors `listReplies`'s
   * own `!viewerIsStaff` gate on `ContentModerationService.excludeHidden`.
   */
  private async topRepliesByPost(
    postIds: string[],
    viewerId: string,
    limit: number,
    excludeModerationHidden: boolean,
  ): Promise<Map<string, CommunityPostReply[]>> {
    const repliesByPost = new Map<string, CommunityPostReply[]>();
    if (!postIds.length) return repliesByPost;

    const rankedRows = await this.replies.manager
      .createQueryBuilder()
      .select('ranked.id', 'id')
      .addSelect('ranked."postId"', 'postId')
      .addSelect('ranked."authorId"', 'authorId')
      .addSelect('ranked.text', 'text')
      .addSelect('ranked."createdAt"', 'createdAt')
      .addSelect('ranked."editedAt"', 'editedAt')
      .addSelect('ranked."deletedAt"', 'deletedAt')
      .addSelect('ranked."deletedById"', 'deletedById')
      .from((subQuery) => {
        const inner = subQuery
          .select('r.id', 'id')
          .addSelect('r.post_id', 'postId')
          .addSelect('r.author_id', 'authorId')
          .addSelect('r.text', 'text')
          .addSelect('r.created_at', 'createdAt')
          .addSelect('r.edited_at', 'editedAt')
          .addSelect('r.deleted_at', 'deletedAt')
          .addSelect('r.deleted_by_id', 'deletedById')
          .addSelect(
            'ROW_NUMBER() OVER (PARTITION BY r.post_id ORDER BY r.created_at ASC, r.id ASC)',
            'rn',
          )
          .from(CommunityPostReply, 'r')
          .where('r.post_id IN (:...postIds)', { postIds });
        this.blockFilter.excludeHidden(inner, viewerId, '"r"."author_id"');
        if (excludeModerationHidden) {
          this.contentModeration.excludeHidden(
            inner,
            CommunityPostsService.SUBJECT_TYPES,
            '"r"."id"',
          );
        }
        return inner;
      }, 'ranked')
      .where('ranked.rn <= :limit', { limit })
      .orderBy('ranked."postId"', 'ASC')
      .addOrderBy('ranked."createdAt"', 'ASC')
      .getRawMany<{
        id: string;
        postId: string;
        authorId: string;
        text: string;
        createdAt: Date;
        editedAt: Date | null;
        deletedAt: Date | null;
        deletedById: string | null;
      }>();

    for (const row of rankedRows) {
      const reply: CommunityPostReply = {
        id: row.id,
        postId: row.postId,
        authorId: row.authorId,
        text: row.text,
        createdAt: new Date(row.createdAt),
        editedAt: row.editedAt ? new Date(row.editedAt) : null,
        deletedAt: row.deletedAt ? new Date(row.deletedAt) : null,
        deletedById: row.deletedById ?? null,
      };
      const list = repliesByPost.get(reply.postId);
      if (list) list.push(reply);
      else repliesByPost.set(reply.postId, [reply]);
    }
    return repliesByPost;
  }

  /**
   * The TRUE total reply count per post, independent of `topRepliesByPost`'s
   * bounded preview — so `CommunityPostDTO.replyCount` still reflects every
   * reply even though `replies` is capped. Same block/mute exclusion as the
   * preview and `listReplies`, so the count matches what a "load more" click
   * can actually page through, not a count of rows the viewer could never
   * reach anyway. Same moderation exclusion too (gated on `viewerIsStaff`,
   * exactly like `listReplies`'s own count via `paginate()`'s
   * `getManyAndCount()`) — otherwise a page of moderator-hidden replies would
   * inflate this count past what `listReplies` can ever actually return,
   * making "load more" appear when every remaining page is entirely hidden.
   */
  private async replyCountByPost(
    postIds: string[],
    viewerId: string,
    viewerIsStaff: boolean,
  ): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    if (!postIds.length) return counts;

    const qb = this.replies
      .createQueryBuilder('r')
      .select('r.post_id', 'postId')
      .addSelect('COUNT(*)', 'count')
      .where('r.post_id IN (:...postIds)', { postIds })
      .groupBy('r.post_id');
    this.blockFilter.excludeHidden(qb, viewerId, '"r"."author_id"');
    if (!viewerIsStaff) {
      this.contentModeration.excludeHidden(
        qb,
        CommunityPostsService.SUBJECT_TYPES,
        '"r"."id"',
      );
    }

    const rows = await qb.getRawMany<{ postId: string; count: string }>();
    for (const row of rows) counts.set(row.postId, Number(row.count));
    return counts;
  }

  /**
   * Reaction summary data, batched AND bounded: an aggregate `COUNT` per
   * (post, key) instead of fetching every reaction row — a post with
   * thousands of reactions used to mean thousands of rows over the wire just
   * to compute 4 numbers. `mine` is resolved separately, scoped to the
   * viewer's own rows (at most 4 per post, per `UQ_community_post_reactions`)
   * rather than pulled out of the full row set.
   */
  private async reactionAggregatesByPost(
    postIds: string[],
    viewerId: string,
  ): Promise<Map<string, ReactionAggregate>> {
    const aggregatesByPost = new Map<string, ReactionAggregate>();
    if (!postIds.length) return aggregatesByPost;

    const aggregateFor = (postId: string): ReactionAggregate => {
      const existing = aggregatesByPost.get(postId);
      if (existing) return existing;
      const created: ReactionAggregate = {
        counts: new Map(),
        mine: new Set(),
      };
      aggregatesByPost.set(postId, created);
      return created;
    };

    const [countRows, mineRows] = await Promise.all([
      this.reactions
        .createQueryBuilder('rx')
        .select('rx.post_id', 'postId')
        .addSelect('rx.key', 'key')
        .addSelect('COUNT(*)', 'count')
        .where('rx.post_id IN (:...postIds)', { postIds })
        .groupBy('rx.post_id')
        .addGroupBy('rx.key')
        .getRawMany<{ postId: string; key: ReactionKey; count: string }>(),
      this.reactions.find({
        where: { postId: In(postIds), userId: viewerId },
        select: { postId: true, key: true },
      }),
    ]);

    for (const row of countRows) {
      aggregateFor(row.postId).counts.set(row.key, Number(row.count));
    }
    for (const row of mineRows) {
      aggregateFor(row.postId).mine.add(row.key);
    }
    return aggregatesByPost;
  }

  private async buildPostDTO(
    post: CommunityPost,
    viewerId: string,
    viewerRole: RosterRole | null,
  ): Promise<CommunityPostDTO> {
    // `replyCount` still uses the viewer's real staff-ness (it drives the
    // client's "load more" trigger against `listReplies`, which DOES withhold
    // hidden replies from non-staff), even though the echoed `replies` preview
    // below deliberately does not (see the comment further down).
    const viewerIsStaff = CommunityPostsService.isStaffRole(viewerRole);
    const [repliesByPost, replyCountByPost, reactionsByPost] =
      await Promise.all([
        this.topRepliesByPost([post.id], viewerId, PAGE_SIZE, false),
        this.replyCountByPost([post.id], viewerId, viewerIsStaff),
        this.reactionAggregatesByPost([post.id], viewerId),
      ]);
    const replyRows = repliesByPost.get(post.id) ?? [];

    const authorIds = nonNullIds([
      post.authorId,
      ...replyRows.map((r) => r.authorId),
    ]);
    const [authors, states, nameMarks] = await Promise.all([
      new MemberLookup(this.profiles).byUserIds(authorIds),
      this.moderationStatesFor(
        [post.id],
        replyRows.map((r) => r.id),
      ),
      this.nameMarks.marksFor(post.communityId, authorIds),
    ]);

    // This is a mutation echo (create/react/delete/restore returns the acted-on
    // post to the actor), so it reflects moderation state via the mappers but
    // does not drop hidden rows — the actor is operating on the post directly.
    const replies = replyRows.map((r) =>
      toCommunityReply(
        r,
        authorRefOf(authors, r.authorId),
        viewerId,
        viewerRole,
        states.get(r.id) ?? CommunityPostsService.VISIBLE,
        nameMarksFor(nameMarks, r.authorId),
      ),
    );
    return toCommunityPost(
      post,
      authorRefOf(authors, post.authorId),
      reactionsByPost.get(post.id) ?? { counts: new Map(), mine: new Set() },
      replies,
      replyCountByPost.get(post.id) ?? replies.length,
      viewerId,
      viewerRole,
      states.get(post.id) ?? CommunityPostsService.VISIBLE,
      nameMarksFor(nameMarks, post.authorId),
    );
  }

  // Batched mapping for a page of posts (`listPosts`): one query each for
  // reply previews/counts/reactions/authors across the whole page instead of
  // N+1 per-post lookups — mirrors `EventsService.summarize` /
  // `CommunitiesService.statsForMany`.
  private async toPostDTOs(
    rows: CommunityPost[],
    communityId: string | null,
    viewerId: string,
    viewerRole: RosterRole | null,
  ): Promise<CommunityPostDTO[]> {
    if (!rows.length) return [];
    const postIds = rows.map((p) => p.id);
    const viewerIsStaff = CommunityPostsService.isStaffRole(viewerRole);

    const [repliesByPostPreview, replyCountByPost, reactionsByPost] =
      await Promise.all([
        // Fold moderation-hidden exclusion into the SQL window itself (when
        // non-staff) — post-filtering it afterward (as this used to) could
        // under-fill a post's reply preview below `PAGE_SIZE` even when
        // enough later-ranked visible replies existed to fill it.
        this.topRepliesByPost(postIds, viewerId, PAGE_SIZE, !viewerIsStaff),
        this.replyCountByPost(postIds, viewerId, viewerIsStaff),
        this.reactionAggregatesByPost(postIds, viewerId),
      ]);
    const allReplyRows = [...repliesByPostPreview.values()].flat();

    const states = await this.moderationStatesFor(
      postIds,
      allReplyRows.map((r) => r.id),
    );
    const isWithheld = (id: string): boolean => {
      const state = states.get(id);
      // Hidden-but-not-removed content is withheld from non-staff; removed
      // content stays (as a tombstone) for everyone.
      return !!state && state.hidden && !state.removed && !viewerIsStaff;
    };

    // Drop hidden posts from a member's feed entirely — pre-existing,
    // post-level pagination behavior; out of scope for this fix (the same
    // fixed-fetch-then-filter shape exists for `listPosts`'s own page/total,
    // untouched here).
    const visiblePosts = rows.filter((post) => !isWithheld(post.id));
    // Reply rows are already moderation-filtered in SQL by `topRepliesByPost`
    // above (when non-staff), so this is now harmless defense-in-depth, not
    // the primary filter.
    const replyRows = allReplyRows.filter((reply) => !isWithheld(reply.id));

    const repliesByPost = groupBy(replyRows, (r) => r.postId);

    const authorIds = new Set<string>();
    for (const p of visiblePosts) if (p.authorId) authorIds.add(p.authorId);
    for (const r of replyRows) if (r.authorId) authorIds.add(r.authorId);
    // The caller names the page's community, so one marks read covers the
    // whole page.
    const [authors, nameMarks] = await Promise.all([
      new MemberLookup(this.profiles).byUserIds([...authorIds]),
      this.nameMarks.marksFor(communityId, [...authorIds]),
    ]);

    return visiblePosts.map((post) => {
      const replies = (repliesByPost.get(post.id) ?? []).map((r) =>
        toCommunityReply(
          r,
          authorRefOf(authors, r.authorId),
          viewerId,
          viewerRole,
          states.get(r.id) ?? CommunityPostsService.VISIBLE,
          nameMarksFor(nameMarks, r.authorId),
        ),
      );
      return toCommunityPost(
        post,
        authorRefOf(authors, post.authorId),
        reactionsByPost.get(post.id) ?? { counts: new Map(), mine: new Set() },
        replies,
        replyCountByPost.get(post.id) ?? replies.length,
        viewerId,
        viewerRole,
        states.get(post.id) ?? CommunityPostsService.VISIBLE,
        nameMarksFor(nameMarks, post.authorId),
      );
    });
  }
}

function groupBy<T>(rows: T[], keyOf: (row: T) => string): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const row of rows) {
    const key = keyOf(row);
    const list = map.get(key);
    if (list) list.push(row);
    else map.set(key, [row]);
  }
  return map;
}

/** Filters a batch of author ids down to the ones worth resolving via
 * `MemberLookup.byUserIds` — a `null` id (the author's account was erased,
 * per `CommunityPost.authorId`'s doc comment) never has a profile to look up,
 * so it's dropped here rather than passed through. */
function nonNullIds(ids: (string | null)[]): string[] {
  return ids.filter((id): id is string => id !== null);
}

/** Safe `Map<string, MemberRef>` lookup for a possibly-null author id: an
 * erased account's post/reply keeps its content but loses its author
 * reference (`CommunityPost.authorId`/`CommunityPostReply.authorId`), so
 * there's nothing to resolve — `null` in, `null` out, without needing every
 * call site to guard the `.get()` itself. */
function authorRefOf(
  authors: Map<string, MemberRef>,
  authorId: string | null,
): MemberRef | null {
  return authorId ? (authors.get(authorId) ?? null) : null;
}
