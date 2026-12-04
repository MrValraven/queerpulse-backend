import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, MoreThanOrEqual, Repository } from 'typeorm';
import { MemberLookup } from '../common/member-ref';
import { ContentModerationService } from '../content-moderation/content-moderation.service';
import { NotificationType } from '../notifications/entities/notification.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { Profile } from '../users/entities/profile.entity';
import { User, UserRole, UserStatus } from '../users/entities/user.entity';
import {
  CommunityOwnerReviewStateDTO,
  toCommunityOwnerReviewRequestDTO,
} from './community-owner-review-response';
import { isCommunityOwnerOfRecord } from './community-act-gate';
import { toStoredPlainText } from './community-plain-text';
import { communityRefusal } from './community-refusals';
import {
  loadCommunityOr404,
  loadMembershipOrRefuse,
  resolveMemberCommunityInterior,
} from './community-staff-access';
import { CreateCommunityOwnerReviewDto } from './dto/create-community-owner-review.dto';
import { CommunityMember } from './entities/community-member.entity';
import {
  CommunityOwnerReviewRequest,
  CommunityOwnerReviewRequestStatus,
} from './entities/community-owner-review-request.entity';
import { Community } from './entities/community.entity';

// Postgres `unique_violation`. The partial unique index
// `UQ_community_owner_review_requests_open` (`WHERE status = 'open'`) is the
// real enforcement of "one open request per community": the pre-check in
// `open()` loses to a concurrent filing between its read and the INSERT, and
// without this the loser sees a 500 instead of the 409 the rule means.
const UNIQUE_VIOLATION = '23505';

/** The platform roles that receive an owner-review alert. Mirrors
 *  `PlatformStaffService`'s `STAFF_ROLES` (moderators and admins). */
const PLATFORM_STAFF_ROLES = [UserRole.Moderator, UserRole.Admin];

/**
 * The rolling window one member's filings are counted over. See the service
 * doc comment's rate-limiting section: at most ONE owner review per member per
 * 24 hours, counted across every community they belong to.
 */
const MEMBER_FILING_WINDOW_MS = 24 * 60 * 60 * 1000;

function isUniqueViolation(error: unknown): boolean {
  const candidate = error as { code?: string; driverError?: { code?: string } };
  return (candidate?.code ?? candidate?.driverError?.code) === UNIQUE_VIOLATION;
}

/**
 * Backs `/communities/:slug/owner-review`, a community's own members flagging
 * that their owner has gone unreachable.
 *
 * An owner who simply stops logging in leaves the whole room stuck: nobody
 * else holds owner-only powers (settings, ownership transfer, the danger
 * zone), and the only remedy was a platform-staff reassignment nobody had a
 * way to ASK for. `communities.needs_owner_review_at` already existed and was
 * stamped by exactly one automatic path (`CommunityOwnerOrphanService
 * .handleOwnerErasure`, an owner who erased their account with no moderator to
 * promote), and the admin surface already queries it. This is the human route
 * onto that same surface.
 *
 * ## Who may file (GOV-02)
 *
 * ANY roster member, at any role, with ONE exception: the owner themselves.
 *
 * Filing used to be restricted to `mod` and `co_owner`, which locked out
 * exactly the community this feature exists for. A small room whose owner
 * vanished and who never appointed a moderator has nobody holding either of
 * those roles, so the report route was dead for every single person in it and
 * the abandonment had no way to be reported at all. Widening it to the roster
 * is the fix.
 *
 * The owner stays refused, with the same message as before: a community's
 * owner flagging themselves as absent is not a signal anyone can act on, and
 * `withdraw` below is their side of this conversation.
 *
 * READING the state (`getState`) is open to the whole roster for the same
 * reason. The client decides whether to show the report control purely from
 * the server-computed `canOpen` flag, so a plain member who cannot read the
 * state can never file either, however permissive `open` becomes.
 *
 * ## Rate limiting a filing
 *
 * Two layers, because they answer two different questions.
 *
 * The controller keeps this repo's established `@Throttle` decorator
 * (`@nestjs/throttler`, bound app-wide as `HttpThrottlerGuard` in
 * `AppModule`), which is the pattern every throttled write route here
 * follows. It bounds a BURST. It cannot express the rule this endpoint
 * actually needs: it keys on client IP, lumping a shared network into one
 * bucket, and it stores its counters in process memory, so they reset on every
 * deploy.
 *
 * The durable rule therefore lives in this service, read straight off
 * `community_owner_review_requests`: one member may file at most ONE owner
 * review across ALL communities in a rolling 24 hours, counted by
 * `requestedByUserId` + `createdAt`, answered as a 429. Opening filing to
 * every roster member is what makes it necessary. Staff are few; members are
 * not, and one motivated person could otherwise flag every room they belong to
 * in a single sitting and bury the platform-staff queue.
 *
 * The count deliberately ignores STATUS, so withdrawing a request does not
 * hand back the allowance. A file-and-withdraw loop would otherwise defeat the
 * whole limit.
 *
 * ## Writing to the community row from here
 *
 * `needsOwnerReviewAt` is stamped and cleared through the `Community`
 * REPOSITORY injected below, deliberately, rather than through
 * `CommunitiesService`. This build does not touch `communities.service.ts`
 * (it is another agent's file in this effort), and the stamp is a single
 * column write with no other lifecycle attached, so a targeted
 * `communities.update(...)` is the whole operation. Anything that needs the
 * community's broader lifecycle rules still belongs in `CommunitiesService`.
 */
@Injectable()
export class CommunityOwnerReviewService {
  private readonly logger = new Logger(CommunityOwnerReviewService.name);

  constructor(
    @InjectRepository(Community)
    private readonly communities: Repository<Community>,
    @InjectRepository(CommunityMember)
    private readonly members: Repository<CommunityMember>,
    @InjectRepository(CommunityOwnerReviewRequest)
    private readonly reviewRequests: Repository<CommunityOwnerReviewRequest>,
    @InjectRepository(Profile)
    private readonly profiles: Repository<Profile>,
    @InjectRepository(User)
    private readonly users: Repository<User>,
    private readonly notifications: NotificationsService,
    private readonly contentModeration: ContentModerationService,
  ) {}

  /**
   * The current state for anyone on the community's roster.
   *
   * Member-tier rather than staff-tier since GOV-02: `canOpen` is what the
   * client renders its report control from, so gating the READ at moderator
   * level would keep the widened filing rule invisible to every member it was
   * widened for.
   *
   * The owner is included as a reader on purpose: a request filed about them
   * is not a secret, and seeing it is what prompts the "I am still here"
   * withdrawal below.
   *
   * Resolved through `resolveMemberCommunityInterior` (ENG-426 follow-up), so
   * a plain member of a community a moderator has hidden or removed gets the
   * same 404 the community's own page, posts and roster already answer with.
   * Staff keep reading it. A member of a merely archived community keeps
   * reading its owner-review state, unchanged.
   */
  async getState(
    slug: string,
    userId: string,
  ): Promise<CommunityOwnerReviewStateDTO> {
    const { community, membership } = await resolveMemberCommunityInterior(
      this.communities,
      this.members,
      this.contentModeration,
      slug,
      userId,
    );
    // Parent staff reach a space through an inherited role with no roster
    // row, and `open` requires one, so the file control must stay off for
    // them.
    return this.buildState(community, membership !== null, userId);
  }

  /**
   * File an owner-review request. Open to ANY roster member since GOV-02, at
   * any role, except the owner.
   *
   * The owner is refused: a community's owner flagging themselves as absent
   * is not a signal anyone can act on, and the withdrawal route below is their
   * side of this conversation.
   *
   * Rate limited per member over a rolling 24 hours across every community, in
   * addition to the controller's `@Throttle` burst limit. See this service's
   * doc comment for why both layers exist.
   *
   * An archived community is read-only (D1): after the roster check its
   * roster hears 409 `COMMUNITY_ARCHIVED`, and a caller off the roster of a
   * private one still hears the unknown-slug 404.
   */
  async open(
    slug: string,
    userId: string,
    dto: CreateCommunityOwnerReviewDto,
  ): Promise<CommunityOwnerReviewStateDTO> {
    const community = await loadCommunityOr404(this.communities, slug);
    // SEC-41: a caller off the roster of a private community gets the same
    // 404 as an unknown slug.
    await loadMembershipOrRefuse(this.members, community, userId);
    if (community.archivedAt != null) {
      throw communityRefusal('COMMUNITY_ARCHIVED');
    }
    // The owner-only tier reads the owner of record, the same check
    // `withdraw` and `buildState` make.
    const isViewerTheOwner = isCommunityOwnerOfRecord(community, userId);
    if (isViewerTheOwner) {
      throw communityRefusal('COMMUNITY_OWNER_REVIEW_OWN_COMMUNITY');
    }

    await this.assertMemberFilingWindowIsClear(userId);

    const alreadyOpen = await this.openRequestFor(community.id);
    if (alreadyOpen) {
      throw communityRefusal('COMMUNITY_OWNER_REVIEW_ALREADY_OPEN');
    }

    const reason = toStoredPlainText(dto.reason);
    let saved: CommunityOwnerReviewRequest;
    try {
      saved = await this.reviewRequests.save(
        this.reviewRequests.create({
          communityId: community.id,
          requestedByUserId: userId,
          reason,
          status: CommunityOwnerReviewRequestStatus.Open,
        }),
      );
    } catch (error) {
      // The pre-check above can lose a race to a concurrent filing; the
      // partial unique index is the real backstop, and this turns its 23505
      // into the same 409 rather than a 500.
      if (isUniqueViolation(error)) {
        throw communityRefusal('COMMUNITY_OWNER_REVIEW_ALREADY_OPEN');
      }
      throw error;
    }

    // The stamp the admin surface queries. Written here through the community
    // repository, see this service's doc comment.
    await this.communities.update(
      { id: community.id },
      { needsOwnerReviewAt: saved.createdAt },
    );
    community.needsOwnerReviewAt = saved.createdAt;

    await this.notifyPlatformStaff(community, userId, reason);

    return this.buildState(community, true, userId, saved);
  }

  /**
   * Withdraw the open request, by the member who filed it or by the
   * community's owner.
   *
   * The owner withdrawing is the "I am still here" signal, so that route also
   * clears `needsOwnerReviewAt` and takes the community off the admin queue.
   * A requester withdrawing does NOT clear it: that same column is set by the
   * automatic orphan path for a community with no owner at all, and by the
   * daily owner-inactivity sweep (`CommunityOwnerInactivityService`), and
   * whoever filed a request must not be able to erase either of those flags by
   * taking their own request back. Platform staff clear it from their own
   * surface.
   *
   * Withdrawing does NOT restore the filer's 24-hour filing allowance, which
   * is counted on `createdAt` regardless of a request's final status.
   *
   * An archived community answers 409 `COMMUNITY_ARCHIVED` after the roster
   * check, the same as `open`.
   */
  async withdraw(
    slug: string,
    userId: string,
  ): Promise<CommunityOwnerReviewStateDTO> {
    const community = await loadCommunityOr404(this.communities, slug);
    // SEC-41: same private-outsider 404 as `open`.
    await loadMembershipOrRefuse(this.members, community, userId);
    if (community.archivedAt != null) {
      throw communityRefusal('COMMUNITY_ARCHIVED');
    }

    const request = await this.openRequestFor(community.id);
    if (!request) {
      throw communityRefusal('COMMUNITY_OWNER_REVIEW_NOT_OPEN');
    }

    const isRequester = request.requestedByUserId === userId;
    const isOwner = isCommunityOwnerOfRecord(community, userId);
    if (!isRequester && !isOwner) {
      throw communityRefusal('COMMUNITY_OWNER_REVIEW_WITHDRAW_FORBIDDEN');
    }

    request.status = CommunityOwnerReviewRequestStatus.Withdrawn;
    request.resolvedAt = new Date();
    const saved = await this.reviewRequests.save(request);

    if (isOwner) {
      await this.communities.update(
        { id: community.id },
        { needsOwnerReviewAt: null },
      );
      community.needsOwnerReviewAt = null;
    }

    return this.buildState(community, true, userId, saved);
  }

  /**
   * The durable per-member filing limit: one owner review across ALL
   * communities in a rolling 24 hours, or a 429.
   *
   * The refusal is `COMMUNITY_OWNER_REVIEW_DAILY_LIMIT`, a plain 429
   * `HttpException` from the refusal catalog. `@nestjs/throttler`'s own
   * `ThrottlerException` is only throwable from inside a guard and carries a
   * fixed "ThrottlerException: Too Many Requests" message. This rule is a
   * product rule about a person and a day, so it gets a message that says so.
   *
   * Counted on `createdAt` with no status filter on purpose: see this
   * service's doc comment. Served by the existing
   * `community_owner_review_requests` scan, which is a small staff-facing
   * table; if it ever grows, the index to add is
   * (`requested_by_user_id`, `created_at`).
   */
  private async assertMemberFilingWindowIsClear(userId: string): Promise<void> {
    const windowStartedAt = new Date(Date.now() - MEMBER_FILING_WINDOW_MS);
    const recentFilingCount = await this.reviewRequests.count({
      where: {
        requestedByUserId: userId,
        createdAt: MoreThanOrEqual(windowStartedAt),
      },
    });
    if (recentFilingCount > 0) {
      throw communityRefusal('COMMUNITY_OWNER_REVIEW_DAILY_LIMIT');
    }
  }

  private async openRequestFor(
    communityId: string,
  ): Promise<CommunityOwnerReviewRequest | null> {
    return this.reviewRequests.findOne({
      where: {
        communityId,
        status: CommunityOwnerReviewRequestStatus.Open,
      },
    });
  }

  /**
   * The state DTO for one viewer. `knownRequest` lets the write paths reuse
   * the row they just saved instead of reading it back: a withdrawn request is
   * still worth returning to the caller who withdrew it, even though it is no
   * longer the community's OPEN request.
   */
  private async buildState(
    community: Community,
    // Whether the viewer holds their OWN roster row here. `open` reads that
    // row, so an inherited-only role (parent staff in a space) cannot file.
    hasOwnRosterRow: boolean,
    viewerUserId: string,
    knownRequest?: CommunityOwnerReviewRequest,
  ): Promise<CommunityOwnerReviewStateDTO> {
    const request = knownRequest ?? (await this.openRequestFor(community.id));
    const requestedBy = request?.requestedByUserId
      ? ((
          await new MemberLookup(this.profiles).byUserIds([
            request.requestedByUserId,
          ])
        ).get(request.requestedByUserId) ?? null)
      : null;

    const isOpen = request?.status === CommunityOwnerReviewRequestStatus.Open;
    const isViewerTheOwner = isCommunityOwnerOfRecord(community, viewerUserId);
    // `getState` reads through `resolveMemberCommunityInterior` (PRD-412),
    // which admits an archived community for its member roster; `open` and
    // `withdraw` both answer an archived community with 409
    // `COMMUNITY_ARCHIVED`. Both controls have to read as unavailable here
    // too, or a member of an archived community sees a button that refuses
    // the moment it is pressed.
    const isCommunityArchived = community.archivedAt !== null;

    return {
      request: request
        ? toCommunityOwnerReviewRequestDTO(request, requestedBy)
        : null,
      needsOwnerReviewAt: community.needsOwnerReviewAt
        ? community.needsOwnerReviewAt.toISOString()
        : null,
      // Two conditions since GOV-02: on the roster and not the owner, and no
      // request currently open. "On the roster" means the viewer's own row,
      // which `open` requires; an inherited role on a space holds none. The 24-hour per-member filing limit is deliberately
      // NOT folded in here: it would cost an extra count query on every read
      // of this surface to hide a control the member is usually entitled to,
      // and a member who does hit it gets a 429 that explains itself.
      canOpen:
        !isCommunityArchived && hasOwnRosterRow && !isViewerTheOwner && !isOpen,
      canWithdraw:
        !isCommunityArchived &&
        isOpen &&
        (isViewerTheOwner || request?.requestedByUserId === viewerUserId),
    };
  }

  /**
   * Best-effort alert to PLATFORM staff (moderators and admins), in its own
   * try/catch after the request row has already committed, the contract every
   * notification path in this module follows.
   *
   * Recipients are resolved exactly the way `PlatformStaffService.list` does:
   * active users holding a staff role. A suspended moderator stops being staff
   * the moment their account changes state, so they stop being paged too.
   *
   * The requesting member is carried in the payload as `actorId` (which is
   * what the notification type's docstring specifies) but is deliberately NOT
   * passed as `createForRecipients`'s `actorId` ARGUMENT, unlike the
   * community-scoped fan-outs. That argument applies the recipient's block and
   * mute list; a platform-staff operational alert must not be droppable by one
   * staff member's personal block of the member who raised it.
   */
  private async notifyPlatformStaff(
    community: Community,
    requesterUserId: string,
    reason: string,
  ): Promise<void> {
    try {
      const staff = await this.users.find({
        where: {
          role: In(PLATFORM_STAFF_ROLES),
          status: UserStatus.Active,
        },
        select: { id: true },
      });
      const recipientIds = staff
        .map((staffUser) => staffUser.id)
        .filter((recipientId) => recipientId !== requesterUserId);
      if (!recipientIds.length) return;

      await this.notifications.createForRecipients(
        recipientIds,
        NotificationType.CommunityOwnerReviewRequested,
        {
          actorId: requesterUserId,
          source: 'community',
          communitySlug: community.slug,
          communityName: community.name,
          reason,
        },
      );
    } catch (error) {
      this.logger.error(
        `Owner review opened for community ${community.id}, but notifying platform staff failed: ${String(error)}`,
      );
    }
  }
}
