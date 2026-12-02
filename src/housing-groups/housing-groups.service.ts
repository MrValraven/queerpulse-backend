import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository, SelectQueryBuilder } from 'typeorm';
import { AdminQueueNotificationsService } from '../admin-queue-notifications/admin-queue-notifications.service';
import { AdminQueueKey } from '../admin-queue-notifications/admin-queue.registry';
import { isUniqueViolation } from '../common/db-errors';
import { MemberLookup, MemberRef } from '../common/member-ref';
import { refuseSelfReview } from '../common/refuse-self-review';
import { DEFAULT_LIST_LIMIT } from '../common/pagination';
import { ContentModeration } from '../content-moderation/entities/content-moderation.entity';
import { MessagingService } from '../messaging/messaging.service';
import { ModAuditService } from '../moderation/mod-audit.service';
import { NotificationType } from '../notifications/entities/notification.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { ReportSubjectType } from '../reports/entities/report.entity';
import { BlockFilterService } from '../social/block-filter.service';
import { Profile } from '../users/entities/profile.entity';
import { UserStatus } from '../users/entities/user.entity';
import {
  Connection,
  ConnectionStatus,
} from '../connections/entities/connection.entity';
import { AffirmingPledgeService } from '../affirming-pledge/affirming-pledge.service';
import { VerificationLevel } from '../verification/verification-level';
import { VerificationService } from '../verification/verification.service';
import { assessHousingRisk } from '../housing-listings/housing-risk';
import { HousingListingType } from '../housing-listings/entities/housing-listing.entity';
import { HousingGroup } from './entities/housing-group.entity';
import {
  GroupJoinRequest,
  GroupJoinRequestStatus,
} from './entities/group-join-request.entity';
import {
  GroupListing,
  GroupListingStatus,
} from './entities/group-listing.entity';
import { CreateHousingGroupDto } from './dto/create-group.dto';
import { UpdateGroupDto } from './dto/update-group.dto';
import {
  describeHousingGroup,
  describeHousingGroupChanges,
} from './housing-group-audit-note';
import { CreateGroupJoinRequestDto } from './dto/create-group-join-request.dto';
import { CreateGroupListingDto } from './dto/create-group-listing.dto';
import { CreateGroupListingEnquiryDto } from './dto/create-group-listing-enquiry.dto';
import { UpdateGroupListingDto } from './dto/update-group-listing.dto';
import { HideGroupListingDto } from './dto/hide-group-listing.dto';
import { DeleteHousingGroupDto } from './dto/delete-housing-group.dto';
import { SetGroupListingStatusDto } from './dto/set-group-listing-status.dto';
import { HOUSING_GROUP_ERROR_CODE } from './housing-groups.constants';
import { ListGroupJoinRequestsQuery } from './dto/list-group-join-requests.query';
import { ListGroupListingQueueQuery } from './dto/list-group-listing-queue.query';
import {
  AdminGroupJoinRequestDTO,
  AdminGroupJoinRequestsPageDTO,
  AdminGroupListingDTO,
  AdminGroupListingsPageDTO,
  GroupListingModerationState,
  HousingGroupDTO,
  MyGroupJoinRequestDTO,
  MyGroupListingDTO,
  isGroupListingBylined,
  PublicGroupListingDTO,
  toAdminGroupJoinRequestDTO,
  toAdminGroupListingDTO,
  toHousingGroupDTO,
  toMyGroupJoinRequestDTO,
  toMyGroupListingDTO,
  toPublicGroupListingDTO,
} from './housing-groups-response';

/** One page of the moderator's group-listing review queue (LOC-19). */
export const GROUP_LISTING_QUEUE_PAGE_SIZE = 20;

/**
 * Emitted in the 403 body when somebody reaches for the inside of an
 * access-gated group that has not let them in: posting a room (ENG-171) or
 * reading the rooms already there (ENG-172). Mirrors the
 * `AFFIRMING_PLEDGE_REQUIRED` and `VERIFICATION_REQUIRED` seams the same method
 * already gates on, so a client can catch the code, open the
 * join-with-screening modal, and retry once a steward has decided.
 */
export const GROUP_MEMBERSHIP_REQUIRED_CODE = 'GROUP_MEMBERSHIP_REQUIRED';

/**
 * The caller's standing with a group, carried in that 403 so the client can
 * tell "your request is still being read" from "you never asked" from "you were
 * turned down". Only ever describes the caller's OWN join requests, so it
 * discloses nothing about the group's roster.
 */
export type GroupMembershipStanding = 'pending' | 'declined' | 'none';

/**
 * Emitted in the 409 body when a member asks to join a group they have already
 * asked to join and heard nothing back from, or already belong to (ENG-472).
 * Same typed-body seam as `GROUP_MEMBERSHIP_REQUIRED`, so the client can say
 * "you've already asked" or "you're already in" from the code alone.
 */
export const GROUP_JOIN_ALREADY_REQUESTED_CODE = 'GROUP_JOIN_ALREADY_REQUESTED';

/**
 * LOC-F13. Emitted in the 409 body when a poster edits a room a moderator took
 * down after a report. An edit lifts no report takedown, so the save would
 * change text nobody can see; the poster's card hides Edit for the same rows
 * and points to the appeal route. Same typed-body seam as the codes above.
 */
export const GROUP_LISTING_REPORT_TAKEDOWN_CODE =
  'GROUP_LISTING_REPORT_TAKEDOWN';

/** The caller's standing carried in that 409: a request still being read, or
 * an approved one. A declined member may apply again, so they never get it. */
export type GroupJoinDuplicateStanding = 'pending' | 'member';

const GROUP_JOIN_DUPLICATE_MESSAGE: Record<GroupJoinDuplicateStanding, string> =
  {
    pending:
      'You have already asked to join this group. You will be notified when a steward decides.',
    member: 'You are already a member of this group.',
  };

/** What each standing is told when they try to POST a room into a gated group.
 * Separate sentences because the next step differs: wait, ask, or accept the
 * answer. Passed explicitly to `requireGroupMembership`, which decides
 * membership once and lets each surface say its own thing about it. */
const GROUP_LISTING_POST_REFUSAL_MESSAGE: Record<
  GroupMembershipStanding,
  string
> = {
  pending:
    'Your request to join this group is still with its stewards. You can share a room here once it is approved.',
  declined:
    'Your request to join this group was not approved, so you cannot share a room here.',
  none: 'This group screens the people who share rooms in it. Ask to join first, and share a room once a steward approves you.',
};

/** The same three standings, told what a READ of a gated group's rooms means
 * for them (ENG-172). The refusal says what is behind the gate and how to get
 * in, and it names nothing that is behind it: no count, no titles, no rents. */
const GROUP_LISTINGS_READ_REFUSAL_MESSAGE: Record<
  GroupMembershipStanding,
  string
> = {
  pending:
    'Your request to join this group is still with its stewards. The rooms shared here open up once it is approved.',
  declined:
    'Your request to join this group was not approved, so the rooms shared here stay inside the group.',
  none: 'This group keeps the rooms shared in it for the people it has let in. Ask to join, and a steward will decide.',
};

/** One page of the moderator's group join-request triage queue (ENG-41). Same
 * size as the listing queue beside it, so the two halves of the same console
 * page at the same rhythm. */
export const GROUP_JOIN_REQUEST_QUEUE_PAGE_SIZE = 20;

/** The subset of a group listing the risk scorer reads. Structurally satisfied
 * by both `CreateGroupListingDto` (submission) and the `GroupListing` entity
 * (an edit re-score), so `assessGroupListingRisk` serves both without either
 * side knowing about the other. */
type GroupListingRiskFields = Pick<
  GroupListing,
  'title' | 'description' | 'neighbourhood' | 'priceEuros' | 'accessibilityInfo'
>;

/**
 * One answer to `GET /housing-groups/:slug/listings`, plus whether that answer
 * is the same for every caller (ENG-172).
 *
 * `isCallerAgnostic` is true only for an OPEN group read anonymously. On an
 * access-gated group the same URL answers 200 to a member and 403 to everyone
 * else, and since PRD-443 a signed-in reader's answer names each room's poster
 * and marks their own rooms, so the controller has to keep both of those out
 * of every shared cache. The service states the fact and the
 * controller decides the header, which keeps HTTP out of here and keeps the
 * cache decision from being re-derived from a flag the controller would have to
 * fetch a second time.
 */
export interface GroupListingsReadResult {
  listings: PublicGroupListingDTO[];
  isCallerAgnostic: boolean;
}

@Injectable()
export class HousingGroupsService {
  private readonly logger = new Logger(HousingGroupsService.name);

  constructor(
    @InjectRepository(HousingGroup)
    private readonly groups: Repository<HousingGroup>,
    @InjectRepository(GroupJoinRequest)
    private readonly joinRequests: Repository<GroupJoinRequest>,
    @InjectRepository(GroupListing)
    private readonly listings: Repository<GroupListing>,
    @InjectRepository(Connection)
    private readonly connections: Repository<Connection>,
    // Read-only, for resolving a listing's poster into a `MemberRef` on the
    // moderator queue (LOC-19). Same `forFeature` overlap pattern as
    // `AdminReadingGroupProposalsService`, so no dependency on ProfilesModule.
    @InjectRepository(Profile)
    private readonly profiles: Repository<Profile>,
    private readonly affirmingPledge: AffirmingPledgeService,
    // Step-up gate + honest risk signal for a group listing (BE-HSG-01), the
    // same two things `HousingListingsService.create` reads it for.
    private readonly verification: VerificationService,
    // The poster is told what happened to their own submission, in-app plus
    // push (LOC-19). QueerPulse sends no email.
    private readonly notifications: NotificationsService,
    private readonly adminQueueNotifications: AdminQueueNotificationsService,
    // ENG-490: the irreversible staff writes here (group delete, listing
    // hide/unhide, join-request triage) each leave a `mod_audit_logs` row
    // naming who acted. Reachable through a `housing_moderator` grant, so the
    // trail is the only record of which grant holder did it.
    private readonly modAudit: ModAuditService,
    // PRD-443: a reader's message about a group room is delivered to its
    // poster as an enquiry, the same one-message thread a member listing's
    // enquiry opens, with messaging's own block refusal.
    private readonly messaging: MessagingService,
    // A block (either way) or the reader's own mute hides the other member's
    // group rooms, the same rule member-listing browse applies (ENG-470).
    private readonly blockFilter: BlockFilterService,
  ) {}

  async listPublished(): Promise<HousingGroupDTO[]> {
    const groups = await this.groups.find({
      where: { published: true },
      order: { createdAt: 'ASC' },
    });
    return groups.map(toHousingGroupDTO);
  }

  async getPublishedBySlug(slug: string): Promise<HousingGroupDTO> {
    const group = await this.groups.findOne({
      where: { slug, published: true },
    });
    if (!group) throw new NotFoundException('Group not found');
    return toHousingGroupDTO(group);
  }

  /**
   * The group's visible listings. Two independent filters, both required
   * (BE-HSG-01): `status = live` is the pre-publication gate (a listing awaiting
   * or failing moderator review has never been public), and `hidden = false` is
   * the post-publication norm-violation takedown. Before the status column
   * existed this read returned every non-hidden row, which meant a brand-new
   * unreviewed listing was live to anonymous visitors the moment it was posted.
   *
   * WHO MAY READ IT (ENG-172). An OPEN group (`isAccessGated: false`) is an
   * open reading room and this stays a fully public, anonymous, shared-cacheable
   * read. An ACCESS-GATED group answers only a member, using the same approved
   * `GroupJoinRequest` that ENG-171 made the post gate: a group described to the
   * community as vetted, whose members answered its own screening questions, had
   * every room inside it readable by anyone holding the slug, along with the
   * rents and how many there were. The whole endpoint refuses rather than
   * returning an emptied list with a count, which was the alternative: a count is
   * itself information about the inside of a screened group, and an empty list
   * would read as "this group has no rooms", which is a lie the client cannot
   * tell from the truth.
   *
   * The refusal is a 403 with the caller's own standing, never a 404. The group,
   * its blurb and its norms are public and deliberately discoverable, so hiding
   * the listings behind a 404 would conceal nothing that the group page does not
   * already show, and would leave the client no way to say what to do next.
   */
  async listVisibleListings(
    slug: string,
    viewerId: string | null,
  ): Promise<GroupListingsReadResult> {
    const group = await this.groups.findOne({
      where: { slug, published: true },
    });
    if (!group) throw new NotFoundException('Group not found');
    // Before the rows are read at all, so a refused caller's request never
    // touches the listings table.
    if (group.isAccessGated) {
      await this.requireGroupMembership(
        group,
        viewerId,
        GROUP_LISTINGS_READ_REFUSAL_MESSAGE,
      );
    }
    const listings = await this.visibleListingsQuery(group.id, viewerId)
      .orderBy('listing.createdAt', 'DESC')
      .addOrderBy('listing.id', 'DESC')
      .limit(DEFAULT_LIST_LIMIT)
      .getMany();
    // PRD-443: the poster is named to signed-in readers only, in ONE batched
    // profile read for the whole page. An anonymous read stays a shape that
    // names nobody, which is what lets an open group's answer be cached.
    // LOC-F2: only rooms posted through the form that names the poster are
    // named, so an older room's poster is never even looked up.
    const posterIds =
      viewerId === null
        ? []
        : [
            ...new Set(
              listings
                .filter(isGroupListingBylined)
                .map((listing) => listing.postedByUserId)
                .filter((userId): userId is string => Boolean(userId)),
            ),
          ];
    const postersByUserId = posterIds.length
      ? await new MemberLookup(this.profiles).byUserIds(posterIds)
      : new Map<string, MemberRef>();
    return {
      listings: listings.map((listing) =>
        toPublicGroupListingDTO(
          listing,
          listing.postedByUserId
            ? (postersByUserId.get(listing.postedByUserId) ?? null)
            : null,
          viewerId,
        ),
      ),
      isCallerAgnostic: !group.isAccessGated && viewerId === null,
    };
  }

  /**
   * The rooms a reader may see in one group: approved (`status = live`),
   * clear of a moderator's norm takedown (`hidden`), and clear of a takedown
   * from a report (PRD-443), which writes a `content_moderation` row keyed by
   * the room's uuid. One definition shared by the group page and the enquiry path, so a
   * room nobody can read is a room nobody can message about either.
   *
   * With a signed-in `viewerId`, rooms posted by someone the viewer blocked,
   * was blocked by, or muted are dropped too (`excludeHidden`), so a blocked
   * pair neither sees nor messages each other's rooms. The filter is a
   * `NOT EXISTS` on the poster column, so a room whose poster's account was
   * erased (`posted_by_user_id` NULL) matches no block and stays visible. An
   * anonymous read has nobody to filter for and stays the shared shape.
   */
  private visibleListingsQuery(
    groupId: string,
    viewerId: string | null = null,
  ): SelectQueryBuilder<GroupListing> {
    const query = this.listings
      .createQueryBuilder('listing')
      .where('listing.groupId = :groupId', { groupId })
      .andWhere('listing.status = :liveStatus', {
        liveStatus: GroupListingStatus.Live,
      })
      .andWhere('listing.hidden = :isHidden', { isHidden: false })
      .andWhere(
        `NOT EXISTS (
          SELECT 1 FROM "content_moderation" "cm"
          WHERE "cm"."subject_type" = :groupListingSubjectType
            AND "cm"."subject_id" = CAST("listing"."id" AS text)
            AND ("cm"."hidden_at" IS NOT NULL OR "cm"."removed_at" IS NOT NULL)
        )`,
        { groupListingSubjectType: ReportSubjectType.GroupListing },
      )
      // SEC-34: a room whose poster is suspended, banned or deactivated leaves
      // the page and takes no enquiries. A room with no poster row at all (the
      // old anonymous form, or an erased account) has nobody whose standing
      // could change, so it stays.
      .andWhere(
        `("listing"."posted_by_user_id" IS NULL OR EXISTS (
          SELECT 1 FROM "users" "poster_user"
          WHERE "poster_user"."id" = "listing"."posted_by_user_id"
            AND "poster_user"."status" = :activePosterStatus
        ))`,
        { activePosterStatus: UserStatus.Active },
      );
    if (viewerId !== null) {
      this.blockFilter.excludeHidden(
        query,
        viewerId,
        '"listing"."posted_by_user_id"',
      );
    }
    return query;
  }

  async listAllForAdmin(): Promise<HousingGroupDTO[]> {
    const groups = await this.groups.find({ order: { createdAt: 'ASC' } });
    return groups.map(toHousingGroupDTO);
  }

  async createGroup(
    dto: CreateHousingGroupDto,
    actorId: string,
  ): Promise<HousingGroupDTO> {
    const existing = await this.groups.findOne({ where: { slug: dto.slug } });
    if (existing) throw new ConflictException('Slug already in use');
    try {
      const saved = await this.groups.save(
        this.groups.create({
          ...dto,
          nameEm: dto.nameEm ?? null,
          norms: dto.norms ?? [],
          screeningQuestions: dto.screeningQuestions ?? [],
        }),
      );
      // ENG-602: creating a group sets who is let in (screening questions,
      // access gate) and what is public (published), so it leaves a row.
      await this.auditStaffAction(
        actorId,
        'housing_group_create',
        `${describeHousingGroup(saved)} created: ${saved.screeningQuestions.length} screening questions, ${saved.norms.length} norms, access gated ${String(saved.isAccessGated)}, published ${String(saved.published)}`,
      );
      return toHousingGroupDTO(saved);
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new ConflictException('Slug already in use');
      }
      throw err;
    }
  }

  async updateGroup(
    id: string,
    dto: UpdateGroupDto,
    actorId: string,
  ): Promise<HousingGroupDTO> {
    const group = await this.groups.findOne({ where: { id } });
    if (!group) throw new NotFoundException('Group not found');
    // Read before `Object.assign` overwrites the row, so the note can say what
    // the update moved (ENG-602).
    const changes = describeHousingGroupChanges(group, dto);
    const heading = describeHousingGroup(group);
    Object.assign(group, dto);
    let saved: HousingGroup;
    try {
      saved = await this.groups.save(group);
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new ConflictException('Slug already in use');
      }
      throw err;
    }
    await this.auditStaffAction(
      actorId,
      'housing_group_update',
      changes.length
        ? `${heading} changed: ${changes.join('; ')}`
        : `${heading} saved with no field changes`,
    );
    return toHousingGroupDTO(saved);
  }

  /**
   * Deletes a group for good (ENG-602). The delete stays hard: a soft delete
   * needs a schema change (a `deleted_at` column plus every group read
   * filtering on it), and the foreign keys from `group_listings` and
   * `group_join_requests` are `ON DELETE CASCADE`, so the group's listings and
   * join requests go with it. Because nothing can be restored afterwards, the
   * caller must give a reason, and the audit note records the reason and how
   * many listings and join requests the cascade removed.
   */
  async deleteGroup(
    id: string,
    actorId: string,
    dto: DeleteHousingGroupDto,
  ): Promise<void> {
    // Read first so the audit note can still name the group once its row is
    // gone: an id alone points at nothing after the delete.
    const group = await this.groups.findOne({ where: { id } });
    if (!group) throw new NotFoundException('Group not found');
    const [listingCount, joinRequestCount] = await Promise.all([
      this.listings.count({ where: { groupId: id } }),
      this.joinRequests.count({ where: { groupId: id } }),
    ]);
    const result = await this.groups.delete({ id });
    if (!result.affected) throw new NotFoundException('Group not found');
    await this.auditStaffAction(
      actorId,
      'housing_group_delete',
      `${describeHousingGroup(group)} deleted for good, cascade removed ${listingCount} listings and ${joinRequestCount} join requests. Reason: ${dto.reason}`,
    );
  }

  /**
   * A member asks to join a group (ENG-472: signed-in active members only).
   *
   * One live request per member per group. A request still being read, or an
   * approved one, answers 409 with the caller's own standing, so a second
   * click neither queues a duplicate for the stewards nor counts the member
   * twice. A declined member may ask again: a decline is an answer to that
   * request, and the group can change its mind about a later one.
   *
   * The duplicate check runs before the pledge gate, so a member who already
   * asked is told so directly. No unique index backs it: a declined row and a
   * fresh request for the same pair must coexist, and the member count reads
   * DISTINCT users, so a rare double-submit race costs the stewards one extra
   * row to decline and never inflates the published figure.
   */
  async createJoinRequest(
    slug: string,
    dto: CreateGroupJoinRequestDto,
    userId: string,
  ): Promise<{ id: string }> {
    const group = await this.groups.findOne({
      where: { slug, published: true },
    });
    if (!group) throw new NotFoundException('Group not found');

    await this.assertNoLiveJoinRequest(group.id, userId);

    // Baseline gate: asking to join commits the member to the affirming pledge.
    await this.affirmingPledge.requireAccepted(userId);

    // Access-gating enforcement: every REQUIRED screening question must have a
    // non-empty answer. Snapshot the prompt text alongside each answer so an
    // admin reviewer reads exactly what was asked.
    const answersById = new Map(
      (dto.answers ?? []).map((answer) => [
        answer.questionId,
        answer.answer.trim(),
      ]),
    );
    const snapshot = group.screeningQuestions.map((question) => {
      const answer = answersById.get(question.id) ?? '';
      if (question.required && answer.length === 0) {
        throw new BadRequestException(
          `Screening question "${question.prompt}" must be answered`,
        );
      }
      return { questionId: question.id, question: question.prompt, answer };
    });

    const saved = await this.joinRequests.save(
      this.joinRequests.create({
        groupId: group.id,
        name: dto.name,
        relationship: dto.relationship,
        answers: snapshot,
        note: dto.note ?? null,
        userId,
        status: GroupJoinRequestStatus.Pending,
      }),
    );
    // PRD-462: tell whoever works the group join-request queue that an
    // application landed. Awaited, but safe to await: `announce` catches
    // everything internally, so a notification failure can never fail the
    // applicant's submission.
    await this.adminQueueNotifications.announce(
      AdminQueueKey.HousingGroupJoinRequests,
      saved.id,
    );
    return { id: saved.id };
  }

  /** 409 when the member already holds a pending or approved request for this
   * group (ENG-472). Two columns only, the same narrow read
   * `requireGroupMembership` makes. Approved wins over pending, since a member
   * who is already in should hear that first. */
  private async assertNoLiveJoinRequest(
    groupId: string,
    userId: string,
  ): Promise<void> {
    const liveRequests = await this.joinRequests.find({
      where: {
        groupId,
        userId,
        status: In([
          GroupJoinRequestStatus.Pending,
          GroupJoinRequestStatus.Approved,
        ]),
      },
      select: { id: true, status: true },
    });
    if (liveRequests.length === 0) return;
    const standing: GroupJoinDuplicateStanding = liveRequests.some(
      (request) => request.status === GroupJoinRequestStatus.Approved,
    )
      ? 'member'
      : 'pending';
    throw new ConflictException({
      statusCode: 409,
      error: 'Conflict',
      message: GROUP_JOIN_DUPLICATE_MESSAGE[standing],
      code: GROUP_JOIN_ALREADY_REQUESTED_CODE,
      membershipStanding: standing,
    });
  }

  /**
   * The steward/moderator triage queue for group join requests, paginated
   * (ENG-41).
   *
   * What this used to do, and why it was worse than a cap: it returned the
   * newest `DEFAULT_LIST_LIMIT` requests in EVERY status as a flat array, and
   * `AdminHousingGroupsPage` then filtered client-side to the pending ones. So
   * the cap did not merely hide the 201st request, it spent the whole budget on
   * already-decided rows. A group carrying 200 approvals newer than one pending
   * request showed a moderator an EMPTY queue while somebody waited. `status`
   * now filters in the query, `total` counts the whole filtered queue, and
   * `page` reaches the rest of it.
   *
   * ORDERING STAYS NEWEST-FIRST here, unlike the community and listing-claim
   * queues, and deliberately so: this is the ordering the console has always
   * shown, the queue is worked as an arrivals list, and nothing is hidden any
   * more, which was the actual defect. Changing the sort would be a separate,
   * product-visible decision.
   *
   * `.offset()`/`.limit()` rather than `.skip()`/`.take()`, matching
   * `listListingQueue` below: this query joins the group and pages it, which is
   * exactly the combination where TypeORM's DISTINCT-subquery pagination
   * misbehaves. And `computeMutualConnections` still runs as TWO bulk queries
   * for the whole page, never one per row.
   */
  async listJoinRequests(
    query: ListGroupJoinRequestsQuery = {},
  ): Promise<AdminGroupJoinRequestsPageDTO> {
    const page = query.page && query.page > 0 ? query.page : 1;
    const pageSize = GROUP_JOIN_REQUEST_QUEUE_PAGE_SIZE;

    const joinRequestsQuery = this.joinRequests
      .createQueryBuilder('request')
      .leftJoinAndSelect('request.group', 'group')
      // `created_at` alone is not a total order, so it is not a safe sort key for
      // offset pagination: two rows written in the same transaction share a
      // statement timestamp, and Postgres is then free to return that tie in
      // either order per query, which is how a row appears on two pages and
      // another appears on none. `id` breaks the tie deterministically. Same
      // reasoning as `PlatformSettingsService.listChanges`.
      .orderBy('request.createdAt', 'DESC')
      .addOrderBy('request.id', 'DESC')
      .offset((page - 1) * pageSize)
      .limit(pageSize);

    if (query.status) {
      joinRequestsQuery.andWhere('request.status = :status', {
        status: query.status,
      });
    }
    if (query.group) {
      joinRequestsQuery.andWhere('group.slug = :groupSlug', {
        groupSlug: query.group,
      });
    }

    const [requests, total] = await joinRequestsQuery.getManyAndCount();
    if (!requests.length) {
      return { items: [], total, page, pageSize };
    }

    // Nothing is filtered out after the fetch, so `total` is exactly the number
    // of rows these pages reach: every request renders, an anonymous applicant
    // simply reads `mutualConnections: null`.
    const mutuals = await this.computeMutualConnections(requests);
    const items = requests.map((request) =>
      toAdminGroupJoinRequestDTO(request, mutuals.get(request.id) ?? null),
    );
    return { items, total, page, pageSize };
  }

  /**
   * Best-effort "mutual connections" trust signal for the admin queue: for each
   * request submitted by a signed-in member, how many of that member's accepted
   * connections are already APPROVED members of the same group. Two extra bulk
   * queries for the whole PAGE (see `listJoinRequests`), no per-row N+1.
   * Returns a map keyed
   * by join-request id; requests without a `userId` are absent (→ `null`).
   *
   * Follow-up: this reads live approved-membership from join requests. If a
   * dedicated `group_members` table lands, key off that instead.
   */
  private async computeMutualConnections(
    requests: GroupJoinRequest[],
  ): Promise<Map<string, number>> {
    const result = new Map<string, number>();
    const identified = requests.filter(
      (request): request is GroupJoinRequest & { userId: string } =>
        request.userId !== null,
    );
    if (identified.length === 0) return result;

    const groupIds = [...new Set(identified.map((request) => request.groupId))];
    const applicantIdSet = new Set(identified.map((request) => request.userId));
    const applicantIds = [...applicantIdSet];

    // Approved members per group (only those with a known user id).
    const approvedRows = await this.joinRequests.find({
      where: { groupId: In(groupIds), status: GroupJoinRequestStatus.Approved },
      select: { groupId: true, userId: true },
    });
    const membersByGroup = new Map<string, Set<string>>();
    for (const row of approvedRows) {
      if (!row.userId) continue;
      const set = membersByGroup.get(row.groupId) ?? new Set<string>();
      set.add(row.userId);
      membersByGroup.set(row.groupId, set);
    }

    // Each applicant's accepted-connection partners. Indexed by asking the
    // applicant-id set about each row once, rather than re-walking every
    // applicant id per row: a page of N requests otherwise scans the whole
    // accepted-connection set N times, and that product grows with both the
    // review queue and members' connection graphs.
    //
    // The two directions are tested independently (two `if`s, never
    // `if`/`else if`) because one row can join two applicants to each other,
    // and it has to be recorded under both of their ids.
    //
    // The loop reads exactly two columns, so the row is projected down to them
    // plus the primary key, which `getMany()` needs to de-duplicate entities.
    // The unbounded TEXT columns (`requestMessage`, `requestReason`) are
    // deliberately left unhydrated: a well-connected page of applicants can
    // match thousands of accepted connections, and none of that prose can
    // reach a return value that is only counts.
    const connectionRows = await this.connections
      .createQueryBuilder('connection')
      .select([
        'connection.id',
        'connection.requesterId',
        'connection.addresseeId',
      ])
      .where('connection.status = :accepted', {
        accepted: ConnectionStatus.Accepted,
      })
      .andWhere(
        '(connection.requesterId IN (:...applicantIds) OR connection.addresseeId IN (:...applicantIds))',
        { applicantIds },
      )
      .getMany();
    const partnersByApplicant = new Map<string, Set<string>>();
    for (const connectionRow of connectionRows) {
      if (applicantIdSet.has(connectionRow.requesterId)) {
        const partners =
          partnersByApplicant.get(connectionRow.requesterId) ??
          new Set<string>();
        partners.add(connectionRow.addresseeId);
        partnersByApplicant.set(connectionRow.requesterId, partners);
      }
      if (applicantIdSet.has(connectionRow.addresseeId)) {
        const partners =
          partnersByApplicant.get(connectionRow.addresseeId) ??
          new Set<string>();
        partners.add(connectionRow.requesterId);
        partnersByApplicant.set(connectionRow.addresseeId, partners);
      }
    }

    for (const request of identified) {
      const partners = partnersByApplicant.get(request.userId);
      const members = membersByGroup.get(request.groupId);
      if (!partners || !members) {
        result.set(request.id, 0);
        continue;
      }
      let count = 0;
      for (const partnerId of partners) {
        if (partnerId !== request.userId && members.has(partnerId)) count += 1;
      }
      result.set(request.id, count);
    }
    return result;
  }

  async triageJoinRequest(
    id: string,
    action: 'approved' | 'declined',
    actorId: string,
  ): Promise<AdminGroupJoinRequestDTO> {
    const request = await this.joinRequests.findOne({ where: { id } });
    if (!request) throw new NotFoundException('Join request not found');
    request.status =
      action === 'approved'
        ? GroupJoinRequestStatus.Approved
        : GroupJoinRequestStatus.Declined;
    await this.joinRequests.save(request);
    await this.auditStaffAction(
      actorId,
      'housing_group_join_request_triage',
      `Group join request ${id} (group ${request.groupId}): ${action}`,
    );
    // The roster IS the set of approved join requests — `computeMutualConnections`
    // above already reads membership that way. Recount after every decision so
    // the published "N members" figure follows the roster instead of being an
    // admin-typed number that drifts from it.
    await this.refreshMemberCount(request.groupId);
    const updated = await this.joinRequests.findOne({
      where: { id },
      relations: { group: true },
    });
    const [mutual] = [
      ...(await this.computeMutualConnections([updated!])).values(),
    ];
    await this.notifyJoinDecided(updated!);
    return toAdminGroupJoinRequestDTO(updated!, mutual ?? null);
  }

  /**
   * Tell the applicant what was decided about their own application (PRD-242).
   *
   * Best-effort and never throws, for the same reason as
   * `notifyListingDecided` below: the decision has already committed by the
   * time this runs, and a notification failure must not turn a completed
   * triage into a 500 the reviewer retries into a second decision.
   *
   * Silently skipped when there is nobody to tell. `userId` is null both for a
   * non-member who applied by name (the access-gated group model lets a
   * non-member ask to be let in) and for a request whose account was erased
   * (`ON DELETE SET NULL`). No actor is passed: the bell says the outcome
   * without naming which reviewer reached it, matching
   * `HousingListingDecision`.
   *
   * `Approved` maps to the payload's `accepted`: the two housing surfaces spell
   * the same outcome differently in their own enums (`GroupJoinRequestStatus`
   * vs `JoinRequestStatus`) and the bell reads ONE word for both.
   */
  private async notifyJoinDecided(request: GroupJoinRequest): Promise<void> {
    if (!request.userId || !request.group) return;
    try {
      await this.notifications.create(
        request.userId,
        NotificationType.HousingJoinDecided,
        {
          source: 'housing',
          kind: 'group',
          slug: request.group.slug,
          name: request.group.name,
          decision:
            request.status === GroupJoinRequestStatus.Approved
              ? 'accepted'
              : 'declined',
        },
      );
    } catch (error) {
      this.logger.warn(
        `Group join decision notification failed for ${request.id}: ${String(error)}`,
      );
    }
  }

  /**
   * The caller's OWN group applications, across every group (PRD-242).
   *
   * The counterpart to the bell row above: a decision that opens a page with no
   * trace of the application on it is still a dead end. Flat rather than
   * per-slug so it matches the co-op read beside it
   * (`HousingService.listMyJoinRequests`) and so one call can also answer "what
   * did I apply to" across the whole surface; the group detail page picks its
   * own row out by slug.
   *
   * Ownership is the `user_id` match itself, so it cannot be widened by a
   * caller: an anonymous application carries a null `user_id`, and SQL equality
   * never matches null, which is what keeps a by-name request unreadable by
   * anyone but the reviewers.
   */
  async listMyJoinRequests(userId: string): Promise<MyGroupJoinRequestDTO[]> {
    const requests = await this.joinRequests.find({
      where: { userId },
      relations: { group: true },
      order: { createdAt: 'DESC' },
      take: DEFAULT_LIST_LIMIT,
    });
    return requests.map(toMyGroupJoinRequestDTO);
  }

  /**
   * Recompute `housing_groups.member_count` from the approved join requests.
   *
   * A full recount rather than an increment/decrement: triage can move a
   * request in either direction (and back), so a delta would drift, whereas
   * this is self-healing — one COUNT and one UPDATE per decision, off the read
   * path entirely so the group page stays a single row read.
   *
   * Counts distinct approved MEMBERS (ENG-472). A member approved on two
   * requests is one person, and a by-name approval with no account behind it
   * (`user_id` NULL, from before join requests became member-only, or after an
   * erasure) is nobody the roster can name. `RecountHousingGroupMembers`
   * applied the same rule to every stored figure once.
   */
  private async refreshMemberCount(groupId: string): Promise<void> {
    const countRow = await this.joinRequests
      .createQueryBuilder('request')
      .select('COUNT(DISTINCT "request"."user_id")', 'memberCount')
      .where('request.groupId = :groupId', { groupId })
      .andWhere('request.status = :approvedStatus', {
        approvedStatus: GroupJoinRequestStatus.Approved,
      })
      .andWhere('"request"."user_id" IS NOT NULL')
      .getRawOne<{ memberCount: string | number }>();
    const memberCount = Number(countRow?.memberCount ?? 0);
    await this.groups.update({ id: groupId }, { memberCount });
  }

  /**
   * Share a housing listing into a group. Four gates, the last three of them
   * the SAME ones the sibling member-listing surface forces
   * (`HousingListingsService.create`). Before BE-HSG-01 this path had only the
   * pledge, so any member who had ticked it could publish an unreviewed advert
   * straight to anonymous visitors:
   *
   *  0. group membership, when the group is access-gated (`requireGroupMembership`),
   *  1. the mandatory LGBTQ+ affirming pledge (the universal baseline),
   *  2. a phone-verification step-up, because the result is publicly browsable,
   *  3. the deterministic `assessHousingRisk` pass (which includes the
   *     discriminatory-language scan), stored for the moderation queue.
   *
   * Gate 0 is ENG-171, and it is what finally makes `isAccessGated` mean
   * something: the flag has been on the entity, documented as "joining requires
   * an approved GroupJoinRequest" and defaulted to true, while no service path
   * read it. A group is described to the community as vetted, its members are
   * screened with its own questions, and until now ANY member of the platform
   * could put a room into ANY published group's queue and, once a moderator
   * cleared it, onto that group's public page. Moderation bounded the damage:
   * no group listing has ever reached a group page before a human approved it.
   * What gate 0 closes is a stranger reaching a screened group's page, and its
   * reviewers' time, without ever passing its screening.
   *
   * And, like the sibling, it lands in `review` — never public until a human
   * clears it. The risk score deliberately does NOT refuse a submission on its
   * own: it sorts the moderator queue riskiest-first, exactly as it does for
   * member listings, and the review state is what actually keeps content off
   * the public page.
   */
  async createListing(
    slug: string,
    dto: CreateGroupListingDto,
    userId: string | null,
  ): Promise<MyGroupListingDTO> {
    const group = await this.groups.findOne({
      where: { slug, published: true },
    });
    if (!group) throw new NotFoundException('Group not found');
    // Gate 0, FIRST of the four on purpose: "you cannot post here at all" has
    // to come before "accept the pledge" and "verify your phone". Sending
    // somebody through a phone verification and only then refusing them is a
    // worse refusal than the honest one.
    //
    // An OPEN group (`isAccessGated: false`) stays open to every active member,
    // which is exactly what the flag is documented to mean on the entity: "when
    // false the group is an open reading room". So this stays a per-group
    // setting a steward already controls.
    if (group.isAccessGated) {
      await this.requireGroupMembership(
        group,
        userId,
        GROUP_LISTING_POST_REFUSAL_MESSAGE,
      );
    }
    // `userId` is typed nullable to mirror `createJoinRequest`'s anonymous
    // path, but the only caller (`POST /housing-groups/:slug/listings`) is
    // `ActiveMemberGuard`-gated, so in practice it is always a member.
    let listerLevel = VerificationLevel.Email;
    if (userId) {
      // Baseline gate: sharing a listing into a group is a member action —
      // commit to the affirming pledge first.
      await this.affirmingPledge.requireAccepted(userId);
      // Step-up gate: what this produces is a publicly-browsable housing
      // advert, so it needs at least a phone-verified account.
      await this.verification.requireLevel(userId, VerificationLevel.Phone);
      // The poster's real assurance level is itself a risk signal.
      listerLevel = await this.verification.levelForUser(userId);
    }
    const assessment = this.assessGroupListingRisk(dto, listerLevel);
    const saved = await this.listings.save(
      this.listings.create({
        groupId: group.id,
        status: GroupListingStatus.Review,
        title: dto.title,
        description: dto.description,
        neighbourhood: dto.neighbourhood,
        priceEuros: dto.priceEuros,
        accessibilityInfo: dto.accessibilityInfo,
        riskScore: assessment.score,
        riskReasons: assessment.reasons,
        postedByUserId: userId,
        // LOC-F2: posted through the form that says the group page names the
        // poster. Set here explicitly; the column default keeps rows from the
        // old anonymous form unnamed.
        isPosterNamed: true,
      }),
    );
    // Every listing lands in `review` straight away (there is no draft
    // state), so `createListing` IS the submit-for-review path. Tell whoever
    // works the housing-group-listing queue that a new one landed. Awaited,
    // but safe to await: `announce` catches everything internally, so a
    // notification failure can never fail the poster's submission.
    await this.adminQueueNotifications.announce(
      AdminQueueKey.HousingGroupListings,
      saved.id,
    );
    // The poster's own view, so the 201 already carries `status: 'review'`.
    // Answering a submission with the public DTO left the client with nothing
    // to show but a title, and no honest way to say what happens next.
    return toMyGroupListingDTO(saved, group);
  }

  /**
   * The caller must hold an APPROVED `GroupJoinRequest` for this group before
   * they may reach inside it: put a room in (ENG-171) or read the rooms already
   * there (ENG-172). Called only for a group whose `isAccessGated` is true.
   *
   * ONE definition of membership, two surfaces. `refusalMessages` is the only
   * thing that varies, because what a refused caller should do next is the same
   * (wait, ask, or accept the answer) while what they were reaching for is not.
   * The standing, the code and the shape of the body are identical, so a client
   * reads both refusals the same way.
   *
   * Why approved join requests are the roster: there is no `group_members`
   * table. `computeMutualConnections` and `refreshMemberCount` both already read
   * membership exactly this way, and `housing_groups.member_count` (the public
   * "N members" figure) counts the distinct members behind these rows
   * (`refreshMemberCount`). Reading it a third way here
   * would be a second definition of the same thing, free to drift. If a
   * dedicated roster table ever lands, all three move together.
   *
   * WHY A 403 AND NOT A 404. The group, its blurb and its norms are `@Public()`
   * and deliberately discoverable: a member reading the group page learns
   * what it is for and asks to join from there. Hiding it from someone who
   * can already read it would conceal nothing and would leave the client
   * with no way to say what to do next. The typed `code` plus the caller's
   * own standing gives it one.
   *
   * NO STAFF EXEMPTION, and no owner exemption, because there is no owner.
   * `HousingGroup` carries no owner or steward column: groups are created and
   * triaged entirely from the admin console (`AdminHousingGroupsController`,
   * `AdminHousingGroupListingsController`), which has a queue and a status
   * endpoint and no create-a-listing endpoint at all. So there is no existing
   * staff workflow this refuses, and inventing a role bypass here would mean
   * injecting staff-role lookups into a service that reads no auth context
   * today. A steward who genuinely wants a room of their own in a group they
   * run approves their own join request, which is a visible roster entry rather
   * than an invisible bypass.
   */
  private async requireGroupMembership(
    group: HousingGroup,
    userId: string | null,
    refusalMessages: Record<GroupMembershipStanding, string>,
  ): Promise<void> {
    // Two columns only: this decides a yes/no and must never hydrate the
    // applicant's screening prose to do it.
    const requests = userId
      ? await this.joinRequests.find({
          where: { groupId: group.id, userId },
          select: { id: true, status: true },
        })
      : [];
    if (
      requests.some(
        (request) => request.status === GroupJoinRequestStatus.Approved,
      )
    ) {
      return;
    }

    // A declined member may ask again (ENG-472), so read the BEST standing
    // they hold: a pending re-application is live news, an old decline is not.
    const standing: GroupMembershipStanding = requests.some(
      (request) => request.status === GroupJoinRequestStatus.Pending,
    )
      ? 'pending'
      : requests.length > 0
        ? 'declined'
        : 'none';

    throw new ForbiddenException({
      statusCode: 403,
      error: 'Forbidden',
      message: refusalMessages[standing],
      code: GROUP_MEMBERSHIP_REQUIRED_CODE,
      groupSlug: group.slug,
      // The caller's OWN standing, so no part of the group's roster leaks.
      membershipStanding: standing,
    });
  }

  /**
   * Runs the shared housing risk scorer over a group listing's submitted text.
   *
   * Two structural notes on the mapping, both deliberate:
   *  - `type` is `Room`: a group listing is a room/place inside a shared home
   *    priced per month, which is exactly what the `Room` rent band models.
   *  - `gallery`/`features` are empty because the group-listing schema has no
   *    photo or amenity fields at all. That makes the scorer's `no_photos`
   *    signal a CONSTANT +5 on every group listing rather than a discriminating
   *    one, so it never changes the queue's relative ordering. Left in place
   *    rather than special-cased, so this surface's score stays directly
   *    comparable with a member listing's.
   */
  private assessGroupListingRisk(
    listing: GroupListingRiskFields,
    listerVerificationLevel: VerificationLevel,
  ) {
    return assessHousingRisk({
      type: HousingListingType.Room,
      title: listing.title,
      // A group listing has no separate short blurb — the neighbourhood is the
      // only other free text on the row, and it is member-typed, so it is
      // scanned too rather than silently exempted.
      blurb: listing.neighbourhood,
      description: `${listing.description} ${listing.accessibilityInfo}`,
      rentEuros: listing.priceEuros,
      accessibilityInfo: listing.accessibilityInfo,
      gallery: [],
      features: [],
      listerVerificationLevel,
    });
  }

  /**
   * The POSTER corrects their own listing (BE-HSG-20). Before this, the only
   * member write on a group listing was the create: a typo in the price could
   * not be fixed and a room that had been let stayed advertised forever, with
   * the poster having to ask a moderator to hide their own post.
   *
   * An edit that changes what the group page shows re-opens the review, exactly
   * as an owner edit does on the sibling member-listing surface (BE-HSG-02):
   * the alternative is a listing approved clean and then rewritten in place.
   * LOC-19 widened that from `live` to every decided state, so answering a
   * moderator's question or fixing what a refusal named actually puts the room
   * back in the queue.
   */
  async updateListing(
    slug: string,
    id: string,
    dto: UpdateGroupListingDto,
    userId: string,
  ): Promise<MyGroupListingDTO> {
    const { group, listing } = await this.loadPostedListingOr404(
      slug,
      id,
      userId,
    );
    // LOC-F13: a report takedown stands until a moderator or an appeal lifts
    // it, so an edit is refused outright with a code the client can name.
    const takedownStates = await this.reportTakedownStatesFor([listing.id]);
    if (takedownStates.has(listing.id)) {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        message:
          'This room was taken down after a report, so it cannot be edited. You can appeal the decision or withdraw the room.',
        code: GROUP_LISTING_REPORT_TAKEDOWN_CODE,
      });
    }
    const before = this.listingContentFingerprint(listing);
    Object.assign(listing, {
      ...(dto.title !== undefined ? { title: dto.title } : {}),
      ...(dto.description !== undefined
        ? { description: dto.description }
        : {}),
      ...(dto.neighbourhood !== undefined
        ? { neighbourhood: dto.neighbourhood }
        : {}),
      ...(dto.priceEuros !== undefined ? { priceEuros: dto.priceEuros } : {}),
      ...(dto.accessibilityInfo !== undefined
        ? { accessibilityInfo: dto.accessibilityInfo }
        : {}),
    });
    // Re-score against the edited text, for the same reason the sibling does: a
    // listing that was clean at submission can be edited into a scam price or
    // discriminatory copy, and the queue must reflect what it says NOW.
    const level = await this.verification.levelForUser(userId);
    const assessment = this.assessGroupListingRisk(listing, level);
    listing.riskScore = assessment.score;
    listing.riskReasons = assessment.reasons;
    // A content change re-opens the review from ANY decided state, not just
    // `live`. Restricting it to `live` left the two states an edit is the
    // ANSWER to permanently stuck: a poster asked a question, or told what to
    // fix, could rewrite their room and it stayed `question`/`declined`
    // forever, because nothing put it back in front of a moderator. A listing
    // already sitting in `review` is left where it is, since it is queued.
    if (
      listing.status !== GroupListingStatus.Review &&
      this.listingContentFingerprint(listing) !== before
    ) {
      listing.status = GroupListingStatus.Review;
      // A re-opened review is a fresh one: the previous verdict and its reason
      // are cleared rather than left standing against text nobody has read yet.
      listing.decidedAt = null;
      listing.decidedBy = null;
      listing.decisionReason = null;
    }
    const saved = await this.listings.save(listing);
    // An edit lifts no report takedown, so the row the poster gets back has to
    // keep saying the room is down. The LOC-F13 refusal above covers a
    // takedown that already stood; this read covers one that lands mid-edit.
    const moderationStates = await this.reportTakedownStatesFor([saved.id]);
    return toMyGroupListingDTO(
      saved,
      group,
      moderationStates.get(saved.id) ?? null,
    );
  }

  /**
   * The POSTER withdraws their own listing (BE-HSG-20) — the "I found someone"
   * / "this is let" path. A hard delete rather than a hide: `hidden` is the
   * MODERATOR's norm-violation takedown and carries a `hiddenReason` for the
   * audit trail, and overloading it with "the poster is done" would make the
   * moderation queue lie about why a listing is down.
   */
  async removeListing(slug: string, id: string, userId: string): Promise<void> {
    const { listing } = await this.loadPostedListingOr404(slug, id, userId);
    await this.listings.remove(listing);
  }

  /**
   * A reader messages the member who posted a room (PRD-443). Before this a
   * group room was read-only: a reader could see the rent and the stairs and
   * had nobody to ask about either.
   *
   * The gates follow the member-listing enquiry
   * (`HousingListingsService.createEnquiry`), in the order that refuses most
   * honestly:
   *  1. the group is published, and on an access-gated group the caller is a
   *     member, with the same refusal the read gives, since a room you cannot
   *     read is a room you cannot ask about;
   *  2. the room is one the group page shows this caller
   *     (`visibleListingsQuery`, block and mute filter included), else 404,
   *     the same answer a member listing's enquiry gives for a home that is
   *     off the board or hidden by a block;
   *  3. there is a poster to write to, and it is somebody else;
   *  4. the affirming pledge and a phone-verified account.
   *
   * Delivery is `MessagingService.deliverEnquiry`, which refuses a blocked
   * pair, so a poster who blocked the reader never hears from them here.
   */
  async createListingEnquiry(
    slug: string,
    id: string,
    userId: string,
    dto: CreateGroupListingEnquiryDto,
  ): Promise<{ conversationId: string }> {
    const group = await this.groups.findOne({
      where: { slug, published: true },
    });
    if (!group) throw new NotFoundException('Group not found');
    if (group.isAccessGated) {
      await this.requireGroupMembership(
        group,
        userId,
        GROUP_LISTINGS_READ_REFUSAL_MESSAGE,
      );
    }
    const listing = await this.visibleListingsQuery(group.id, userId)
      .andWhere('listing.id = :listingId', { listingId: id })
      .getOne();
    if (!listing) throw new NotFoundException('Listing not found');
    // LOC-F2: a room posted through the old anonymous form names nobody, and an
    // enquiry would name its poster through the thread it opens. The page
    // offers no "Message" on such a room, so only a hand-made call lands here.
    if (!isGroupListingBylined(listing)) {
      throw new BadRequestException('This room does not take messages');
    }
    const posterId = listing.postedByUserId;
    if (posterId === null) {
      throw new BadRequestException(
        'This room no longer has a poster to contact',
      );
    }
    if (posterId === userId) {
      throw new BadRequestException(
        'You cannot send an enquiry about your own room',
      );
    }
    await this.affirmingPledge.requireAccepted(userId);
    await this.verification.requireLevel(userId, VerificationLevel.Phone);
    return this.messaging.deliverEnquiry(userId, posterId, dto.body);
  }

  /**
   * Every room the caller has submitted to this group, in whatever state it is
   * in (LOC-19). The public group read shows only what a moderator has cleared,
   * so before this existed a member who posted a room saw it vanish and had no
   * surface anywhere that could tell them it was waiting, had gone up, had a
   * question against it, or had been refused.
   *
   * Their own rows, resolved by `postedByUserId`, so ownership is the query
   * rather than something the client asserts and a 403 corrects afterwards.
   */
  async listMyListings(
    slug: string,
    userId: string,
  ): Promise<MyGroupListingDTO[]> {
    const group = await this.groups.findOne({
      where: { slug, published: true },
    });
    if (!group) throw new NotFoundException('Group not found');
    const listings = await this.listings.find({
      where: { groupId: group.id, postedByUserId: userId },
      order: { createdAt: 'DESC' },
      take: DEFAULT_LIST_LIMIT,
    });
    const moderationStates = await this.reportTakedownStatesFor(
      listings.map((listing) => listing.id),
    );
    return listings.map((listing) =>
      toMyGroupListingDTO(
        listing,
        group,
        moderationStates.get(listing.id) ?? null,
      ),
    );
  }

  /**
   * The report takedown on each of these rooms, keyed by room id. Rooms with
   * no takedown are absent. Reads the same `content_moderation` rows
   * `visibleListingsQuery` withholds on, so the poster's list and the group
   * page agree about which rooms are down. One `IN (...)` query for the page.
   *
   * Read through the listing repository's own manager, so the one lookup
   * needs no `ContentModerationModule` import here.
   */
  private async reportTakedownStatesFor(
    listingIds: readonly string[],
  ): Promise<Map<string, GroupListingModerationState>> {
    const states = new Map<string, GroupListingModerationState>();
    if (listingIds.length === 0) return states;
    const rows = await this.listings.manager.find(ContentModeration, {
      where: {
        subjectType: ReportSubjectType.GroupListing,
        subjectId: In([...listingIds]),
      },
      select: { subjectId: true, hiddenAt: true, removedAt: true },
    });
    for (const row of rows) {
      if (row.removedAt !== null) {
        states.set(row.subjectId, 'removed');
      } else if (row.hiddenAt !== null) {
        states.set(row.subjectId, 'hidden');
      }
    }
    return states;
  }

  /** Loads a listing in the given group that the caller actually posted, with
   * the group it belongs to. 404 for a listing that is not in this group, 403
   * for someone else's (and for a listing with no recorded poster, which
   * nobody can edit). */
  private async loadPostedListingOr404(
    slug: string,
    id: string,
    userId: string,
  ): Promise<{ group: HousingGroup; listing: GroupListing }> {
    const group = await this.groups.findOne({
      where: { slug, published: true },
    });
    if (!group) throw new NotFoundException('Group not found');
    const listing = await this.listings.findOne({
      where: { id, groupId: group.id },
    });
    if (!listing) throw new NotFoundException('Listing not found');
    if (!listing.postedByUserId || listing.postedByUserId !== userId) {
      throw new ForbiddenException('Only the poster can do that');
    }
    // The group rides back with the listing because the poster-facing DTO
    // names the group it belongs to, and the relation is never loaded here.
    return { group, listing };
  }

  /** The fields the group page actually shows, fingerprinted so `updateListing`
   * can tell a real edit from a PATCH that re-sends the same values. */
  private listingContentFingerprint(listing: GroupListing): string {
    return JSON.stringify([
      listing.title,
      listing.description,
      listing.neighbourhood,
      listing.priceEuros,
      listing.accessibilityInfo,
    ]);
  }

  async listAllListingsForAdmin(
    groupSlug?: string,
  ): Promise<AdminGroupListingDTO[]> {
    // RISKIEST first, then newest — the same queue order the sibling
    // `HousingListingsService.listAllForAdmin` uses, so the listings most
    // likely to carry discriminatory text, a scam price or off-platform payment
    // language surface at the top with their machine reasons attached.
    const query = this.listings
      .createQueryBuilder('listing')
      .leftJoinAndSelect('listing.group', 'group')
      .orderBy('listing.riskScore', 'DESC')
      .addOrderBy('listing.createdAt', 'DESC')
      .take(DEFAULT_LIST_LIMIT);
    if (groupSlug) query.where('group.slug = :groupSlug', { groupSlug });
    const listings = await query.getMany();
    // Explicit arrow: `toAdminGroupListingDTO`'s second parameter is the
    // poster ref, and a bare point-free `.map` would hand it the array index.
    return listings.map((listing) => toAdminGroupListingDTO(listing));
  }

  /**
   * The paginated review queue a moderator actually works from (LOC-19).
   *
   * Sibling of `listAllListingsForAdmin`, which stays exactly as it is: that
   * one returns a single uncapped slab of every listing ever posted for the
   * existing admin-housing console, and this one answers "what is still
   * waiting on me", filtered and paged, with the poster resolved so a decision
   * can be addressed to a person.
   *
   * Ordering is riskiest-first then newest, the same order the slab uses, so
   * the listings most likely to carry discriminatory text, a scam price or
   * off-platform payment language surface at the top with their machine
   * reasons attached.
   *
   * `.offset()`/`.limit()` rather than `.skip()`/`.take()`: this query joins
   * the group and pages it, which is exactly the combination where TypeORM's
   * DISTINCT-subquery pagination misbehaves. The two profile lookups are ONE
   * batched query for the whole page, never one per row.
   */
  async listListingQueue(
    query: ListGroupListingQueueQuery,
  ): Promise<AdminGroupListingsPageDTO> {
    const page = query.page && query.page > 0 ? query.page : 1;
    const pageSize = GROUP_LISTING_QUEUE_PAGE_SIZE;

    const listingQueryBuilder = this.listings
      .createQueryBuilder('listing')
      .leftJoinAndSelect('listing.group', 'group')
      .orderBy('listing.riskScore', 'DESC')
      .addOrderBy('listing.createdAt', 'DESC')
      .offset((page - 1) * pageSize)
      .limit(pageSize);

    if (query.status) {
      listingQueryBuilder.andWhere('listing.status = :status', {
        status: query.status,
      });
    }
    if (query.group) {
      listingQueryBuilder.andWhere('group.slug = :groupSlug', {
        groupSlug: query.group,
      });
    }
    if (query.hidden !== undefined) {
      listingQueryBuilder.andWhere('listing.hidden = :hidden', {
        hidden: query.hidden,
      });
    }

    const [rows, total] = await listingQueryBuilder.getManyAndCount();
    if (!rows.length) {
      return { items: [], total, page, pageSize };
    }

    const posterIds = [
      ...new Set(
        rows
          .map((listing) => listing.postedByUserId)
          .filter((userId): userId is string => Boolean(userId)),
      ),
    ];
    const refsByUserId = posterIds.length
      ? await new MemberLookup(this.profiles).byUserIds(posterIds, {
          inactive: 'include',
        })
      : new Map<string, MemberRef>();

    const items = rows.map((listing) =>
      toAdminGroupListingDTO(
        listing,
        listing.postedByUserId
          ? (refsByUserId.get(listing.postedByUserId) ?? null)
          : null,
      ),
    );

    return { items, total, page, pageSize };
  }

  /**
   * Moderator/admin: move a group listing through its pre-publication review
   * (BE-HSG-01). This is the ONLY way a listing becomes public — members never
   * self-transition, mirroring `HousingListingsService.setStatus`.
   *
   * LOC-19 turned this from a status write into a decision (the whole point of
   * the item: a member submitted a room and the platform acknowledged receipt
   * and did nothing):
   *  - `declined` and `question` REQUIRE a reason. A refusal with no sentence
   *    attached, and a question with no question in it, are the two failures
   *    this endpoint exists to stop.
   *  - Who decided, when, and why are recorded on the row.
   *  - The poster is told, in-app plus push, for every outcome except a return
   *    to `review`. That one is the queue's own bookkeeping ("nobody has
   *    decided yet"), so there is nothing to report.
   *
   * IDEMPOTENT on a repeat of the same decision: a listing already carrying
   * that exact `status` with a decision stamped is returned unchanged, so a
   * double-clicked approve or a second moderator working the same queue cannot
   * send the poster the same verdict twice.
   */
  async setListingStatus(
    id: string,
    dto: SetGroupListingStatusDto,
    adminUserId: string,
  ): Promise<AdminGroupListingDTO> {
    const reason = HousingGroupsService.trimToNull(dto.reason);
    const isRefusal = dto.status === GroupListingStatus.Declined;
    const isQuestion = dto.status === GroupListingStatus.Question;
    if (!reason && (isRefusal || isQuestion)) {
      throw new BadRequestException(
        isRefusal
          ? 'A declined listing needs a reason the poster can read.'
          : 'Send the poster the question you need answered.',
      );
    }

    const listing = await this.listings.findOne({
      where: { id },
      relations: { group: true },
    });
    if (!listing) throw new NotFoundException('Listing not found');
    // SEC-144: a group listing has exactly one person behind it, the member
    // who posted it. `HousingGroup` has no owner or steward column (see
    // `requireGroupMembership`), so the poster is the only one this decision
    // is about, and a moderator who posted it cannot decide on it.
    refuseSelfReview(
      adminUserId,
      [listing.postedByUserId],
      HOUSING_GROUP_ERROR_CODE.HOUSING_GROUP_LISTING_SELF_REVIEW,
      'Someone else has to review a group listing you posted',
    );

    if (listing.status === dto.status && listing.decidedAt) {
      return this.toAdminListingDTO(listing);
    }

    listing.status = dto.status;
    listing.decidedAt = new Date();
    listing.decidedBy = adminUserId;
    listing.decisionReason = reason;
    await this.listings.save(listing);

    if (dto.status !== GroupListingStatus.Review) {
      await this.notifyListingDecided(listing, dto.status, reason);
    }

    return this.toAdminListingDTO(listing);
  }

  /** Hand-map a listing to the admin DTO with its poster resolved. */
  private async toAdminListingDTO(
    listing: GroupListing,
  ): Promise<AdminGroupListingDTO> {
    if (!listing.postedByUserId) return toAdminGroupListingDTO(listing, null);
    const refsByUserId = await new MemberLookup(this.profiles).byUserIds(
      [listing.postedByUserId],
      { inactive: 'include' },
    );
    return toAdminGroupListingDTO(
      listing,
      refsByUserId.get(listing.postedByUserId) ?? null,
    );
  }

  /**
   * Best-effort "here is what happened to the room you posted" to the poster,
   * in-app plus push. Never throws: the decision has already committed by the
   * time this runs, and a notification failure must not turn a completed
   * review into a 500 the moderator retries into a second decision.
   *
   * Only the listing's title, the group it was posted into and the moderator's
   * own words travel. The description, price and accessibility text stay on
   * the page the deep link opens.
   */
  private async notifyListingDecided(
    listing: GroupListing,
    // `hidden` is the post-publication takedown (`setListingHidden`, PRD-463),
    // which lives on its own column beside `status`.
    status: GroupListingStatus | 'hidden',
    reason: string | null,
  ): Promise<void> {
    if (!listing.postedByUserId) return;
    try {
      await this.notifications.create(
        listing.postedByUserId,
        NotificationType.GroupListingDecided,
        {
          source: 'housing_group',
          decision: status,
          listingTitle: listing.title,
          ...(listing.group
            ? { groupSlug: listing.group.slug, groupName: listing.group.name }
            : {}),
          ...(reason ? { reason } : {}),
        },
      );
    } catch (error) {
      this.logger.warn(
        `Failed to notify poster of group listing ${listing.id}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /** Empty or whitespace-only free text stores as NULL, never as a blank. */
  private static trimToNull(value: string | undefined | null): string | null {
    const trimmed = value?.trim();
    return trimmed ? trimmed : null;
  }

  /**
   * Moderator/admin: take a group listing down for a norm violation, or put it
   * back (PRD-463, ENG-490).
   *
   * Hiding REQUIRES a reason (`HideGroupListingDto` enforces it; the check
   * here backs it up for any caller that skips the pipe). The reason is stored
   * on the row, and the poster is told in-app plus push through the same
   * `GroupListingDecided` bell a review decision uses: `decision: 'hidden'`
   * with the moderator's reason, or `decision: 'live'` when the listing comes
   * back. Every call leaves an audit row naming the acting staff member.
   */
  async setListingHidden(
    id: string,
    dto: HideGroupListingDto,
    actorId: string,
  ): Promise<AdminGroupListingDTO> {
    const reason = dto.hidden
      ? HousingGroupsService.trimToNull(dto.reason)
      : null;
    if (dto.hidden && !reason) {
      throw new BadRequestException(
        'A hidden listing needs a reason the poster can read.',
      );
    }
    const listing = await this.listings.findOne({ where: { id } });
    if (!listing) throw new NotFoundException('Listing not found');
    // SEC-144: putting a hidden listing back on the board is a staff approval
    // too, so a moderator cannot unhide a listing they posted. Hiding your own
    // listing stays open: it only takes content down.
    if (!dto.hidden) {
      refuseSelfReview(
        actorId,
        [listing.postedByUserId],
        HOUSING_GROUP_ERROR_CODE.HOUSING_GROUP_LISTING_SELF_REVIEW,
        'Someone else has to put back a group listing you posted',
      );
    }
    // The poster hears about a change on the board, once. Both directions
    // speak only for a `live` listing: one still in review, question or
    // declined was never on the board, so taking it down or putting it back
    // changes nothing its poster can see. A repeated hide with the same reason
    // (a double click, two moderators on one queue) tells them nothing new.
    const isLive = listing.status === GroupListingStatus.Live;
    const shouldNotifyPoster = dto.hidden
      ? isLive && (!listing.hidden || listing.hiddenReason !== reason)
      : isLive && listing.hidden;
    listing.hidden = dto.hidden;
    listing.hiddenReason = reason;
    await this.listings.save(listing);
    await this.auditStaffAction(
      actorId,
      dto.hidden
        ? 'housing_group_listing_hide'
        : 'housing_group_listing_unhide',
      reason
        ? `Group listing ${id} "${listing.title}": ${reason}`
        : `Group listing ${id} "${listing.title}"`,
    );
    const updated = await this.listings.findOne({
      where: { id },
      relations: { group: true },
    });
    if (shouldNotifyPoster) {
      await this.notifyListingDecided(
        updated!,
        dto.hidden ? 'hidden' : GroupListingStatus.Live,
        reason,
      );
    }
    return this.toAdminListingDTO(updated!);
  }

  /**
   * Appends one `mod_audit_logs` row for an irreversible housing-group staff
   * write (ENG-490). No report and no target member, so the target id and
   * what was decided travel in `note`, the column the audit feed shows and its
   * free-text filter searches.
   *
   * Best-effort, the posture `ForumThreadsService.auditThreadAction` takes:
   * the write this documents has already committed, so a failed audit insert
   * is logged and swallowed. A 500 here would invite the reviewer to retry an
   * action that already happened.
   */
  private async auditStaffAction(
    actorId: string,
    action: string,
    note: string,
  ): Promise<void> {
    try {
      await this.modAudit.writeAuditLog(null, actorId, action, undefined, note);
    } catch (error) {
      this.logger.warn(
        `Failed to write the ${action} audit row: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
}
