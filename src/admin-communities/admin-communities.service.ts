import { ConflictException, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { DataSource, EntityManager, In, Not, Repository } from 'typeorm';
import { isSubjectBySnapshotOrAuthor } from '../moderation/report-about-actor';
import { ReportSubjectResolverService } from '../moderation/report-subject-resolver.service';
import { MemberLookup } from '../common/member-ref';
import { Paginated, normalizePage, paginate } from '../common/pagination';
import {
  ACCOUNT_REMOVED,
  AccountRemovedEvent,
} from '../ban-evasion/ban-evasion.events';
import { RemovalKind } from '../ban-evasion/entities/removed-account-signal.entity';
import {
  COMMUNITY_BAN_AUDIT_ACTION,
  CommunityGovernanceLogService,
} from '../communities/community-governance-log.service';
import { ROSTER_TIER_ROLES } from '../communities/community-act-gate';
import { communityRefusal } from '../communities/community-refusals';
import {
  bookClubCannotBeFeaturedError,
  bookClubNoSpacesError,
  isBookClub,
} from '../communities/community-kind';
import {
  COMMUNITY_MEMBER_LEFT,
  CommunityMemberLeftEvent,
} from '../communities/community.events';
import { CommunityBan } from '../communities/entities/community-ban.entity';
import { GovernanceLogAction } from '../communities/entities/community-governance-log.entity';
import {
  CommunityMember,
  RosterRole,
} from '../communities/entities/community-member.entity';
import { CommunityPost } from '../communities/entities/community-post.entity';
import { CommunityPostReply } from '../communities/entities/community-post-reply.entity';
import {
  Community,
  CommunityFrozenReason,
} from '../communities/entities/community.entity';
import { SubcommunityCascadeService } from '../communities/subcommunity-cascade.service';
// TS-13: a reported gathering photograph resolves to the community through its
// album's gathering. `Event` is imported under the name `Gathering` because
// this file already talks about weekly activity "events" in prose and the
// report scope reads two different tables that both want the word.
import { EventPhoto } from '../events/entities/event-photo.entity';
import { Event as Gathering } from '../events/entities/event.entity';
import { NotificationType } from '../notifications/entities/notification.entity';
import { NotificationsService } from '../notifications/notifications.service';
import {
  Report,
  ReportStatus,
  ReportSubjectType,
} from '../reports/entities/report.entity';
import { Profile } from '../users/entities/profile.entity';
import { User } from '../users/entities/user.entity';
import {
  SUBCOMMUNITIES_NOT_ALLOWED_CODE,
  TOP_LEVEL_WHERE,
} from '../communities/subcommunity-rules';
import {
  communityMemberAccountInactiveError,
  communityMemberNotOnRosterError,
} from '../communities/community-roster-errors';
import {
  AdminCommunityDetailDTO,
  AdminCommunityListDTO,
  AdminCommunityModeratorDTO,
  AdminCommunityQueueItemDTO,
  AdminCommunitySpaceDTO,
  AdminGovernanceLogEntryDTO,
  adminModeratorRoleFor,
  CommunityAggregates,
  toAdminCommunityCard,
  toAdminCommunityDetail,
  toAdminGovernanceLogEntry,
  toAdminModerator,
} from './admin-communities-response';
import {
  COMMUNITY_SCOPED_SUBJECT_TYPES,
  CommunityContentSubjectType,
  CommunityReportTotals,
  summariseReportsByCommunity,
} from './community-report-scope';
import { ListAdminCommunityGovernanceLogQuery } from './dto/list-community-governance-log.query';
import { UpdateAdminCommunitySettingsDto } from './dto/update-admin-community-settings.dto';
import { SpaceRequestApprovalsService } from './space-request-approvals.service';

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;

/** The sparkline is always this many weekly buckets, oldest first. The admin
 *  UI divides by `length - 1` to space the points, so a short array would
 *  render as NaN — a quiet community gets eight zeros, never fewer. */
const SPARKLINE_WEEK_COUNT = 8;
const SPARKLINE_WINDOW_MS = SPARKLINE_WEEK_COUNT * WEEK_MS;

/** Roster roles that count as moderation staff: the owner, the co-owners and
 *  the moderators. Plain members are excluded. Read from the staff tier of the
 *  community act gate. */
const MODERATOR_ROLES: RosterRole[] = [...ROSTER_TIER_ROLES.staff];

/** Payload cap for `listCommunities`: `this.communities.find(...)` had no
 *  `take` at all — an unbounded, full-platform scan on every admin dashboard
 *  load (AUDIT-2026-07-30.md §I "admin-communities full-platform scan").
 *  Well above current scale; matches the precedent at
 *  `admin-trust-network.service.ts`'s `MAX_NODES`. `listCommunities` surfaces
 *  a hit on this cap through `AdminCommunityListDTO.truncated` — mirroring
 *  `AdminTrustNetworkService`'s `TrustNetworkDTO.truncated` — in addition to
 *  the logger warning below. */
const MAX_LISTED_COMMUNITIES = 1000;

/** Payload cap for `loadReportScope`'s platform-wide report scan (AUDIT item
 *  #18). That query filtered only on `subjectType IN (...)` with no `take` — an
 *  unbounded read of every post/reply/community report on the platform, run on
 *  both admin endpoints (`getCommunity(slug)` pays it just to render one
 *  community's queue). Sized well above `MAX_LISTED_COMMUNITIES` because reports
 *  naturally outnumber communities and this set feeds the platform-wide
 *  aggregate report counts, not a single page; ordered `created_at DESC` so the
 *  cap keeps the newest reports. Like `MAX_LISTED_COMMUNITIES`, a hit on this
 *  cap is surfaced through the response body's `truncated` flag
 *  (`AdminCommunityListDTO.truncated` on `listCommunities`,
 *  `AdminCommunityDetailDTO.truncated` on `getCommunity`) in addition to the
 *  logger warning, and the new `IDX_reports_subject_type_created_at`
 *  (`1785903000000-AddReportsSubjectTypeCreatedAtIndex`) lets Postgres serve the
 *  `subject_type IN (...) ORDER BY created_at DESC LIMIT` as a bounded index
 *  scan rather than sorting the whole table first. */
const MAX_SCANNED_REPORTS = 2000;

// `post`/`reply` subject ids end up bound against `post.id`/`reply.id`, both
// `@PrimaryGeneratedColumn('uuid')`. `Report.subjectId` is only ever validated
// as a 1-200 char string (`CreateReportDto`) — `ReportsService.create` never
// checks it resolves to a real row — so a member can file `POST /reports`
// with a non-UUID `subjectId` (e.g. `"x"`) and Postgres will reject any `IN
// (...)` that binds it against a uuid column with "invalid input syntax for
// type uuid", 500ing this read model on every dashboard load until the row is
// deleted by hand.
//
// Defined locally rather than imported from `ModerationService` (the only
// other place this pattern exists, at `src/moderation/moderation.service.ts`
// ~L62): that constant is a private implementation detail of a different
// feature module's service class, not exported, and not a shared utility —
// importing it would mean either reaching into another module's internals or
// widening moderation's public surface just to hand this module one regex.
// Same pattern, deliberately duplicated rather than coupled.
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** One row of the 56-day activity windows, shared by posts and replies. */
interface CommunityActivityRow {
  communityId: string;
  authorId: string;
  createdAt: Date;
}

/** One row of the content-id → community-id maps. */
interface CommunityContentIdRow {
  contentId: string;
  communityId: string;
}

/** The reports for a set of communities, plus the two lookup maps needed to
 *  attribute each one back to its community. Loaded once per request and
 *  shared by the aggregates and the scoped queue. */
interface CommunityReportScope {
  reports: Report[];
  communityIdBySubjectId: Map<string, string>;
  slugToCommunityId: Map<string, string>;
  /** True when `MAX_SCANNED_REPORTS` capped `reports` below the platform's
   *  actual community-scoped report count. */
  truncated: boolean;
}

function emptyCommunityAggregates(): CommunityAggregates {
  return {
    memberCount: 0,
    activeThisWeek: 0,
    postsThisWeek: 0,
    weeklyActivity: new Array<number>(SPARKLINE_WEEK_COUNT).fill(0),
    totalReportCount: 0,
    openReportCount: 0,
    overdueOpenReportCount: 0,
    severityWeightedOpenLoad: 0,
    // Only meaningful once seeded per-community from `community.createdAt` in
    // `aggregatesForMany`; defaults to 0 (treated as brand-new) for the
    // defensive `?? emptyCommunityAggregates()` fallbacks in `listCommunities`
    // and `getCommunity`, which should never actually be reached.
    communityAgeInDays: 0,
  };
}

/** Whole days elapsed between `community.createdAt` and `now`. Negative
 *  clock skew (a `createdAt` briefly in the future) floors at 0 rather than
 *  going negative, which would otherwise make a community look even younger
 *  than "brand new". */
function communityAgeInDaysFor(createdAt: Date, now: Date): number {
  return Math.max(
    0,
    Math.floor((now.getTime() - createdAt.getTime()) / DAY_MS),
  );
}

/**
 * Read model behind the admin dashboard's communities tab.
 *
 * Every aggregate is computed with queries batched across the whole community
 * set — one query per metric, never one query per community — following the
 * grouped-count pattern in `CommunitiesService.statsForMany`.
 */
@Injectable()
export class AdminCommunitiesService {
  private readonly logger = new Logger(AdminCommunitiesService.name);

  constructor(
    @InjectRepository(Community)
    private readonly communities: Repository<Community>,
    @InjectRepository(CommunityMember)
    private readonly communityMembers: Repository<CommunityMember>,
    @InjectRepository(CommunityPost)
    private readonly communityPosts: Repository<CommunityPost>,
    @InjectRepository(CommunityPostReply)
    private readonly communityPostReplies: Repository<CommunityPostReply>,
    @InjectRepository(Report)
    private readonly reports: Repository<Report>,
    @InjectRepository(Profile)
    private readonly profiles: Repository<Profile>,
    @InjectRepository(User)
    private readonly users: Repository<User>,
    @InjectRepository(CommunityBan)
    private readonly bans: Repository<CommunityBan>,
    private readonly dataSource: DataSource,
    private readonly governanceLog: CommunityGovernanceLogService,
    private readonly subcommunityCascade: SubcommunityCascadeService,
    private readonly eventEmitter: EventEmitter2,
    private readonly spaceRequestApprovals: SpaceRequestApprovalsService,
    private readonly notifications: NotificationsService,
  ) {}

  async listCommunities(): Promise<AdminCommunityListDTO> {
    // `take` bounds the scan to `MAX_LISTED_COMMUNITIES` — `IDX_communities_created_at`
    // (`1785700200000-AddCommunitiesCreatedAtIndex`) lets Postgres serve this
    // `ORDER BY created_at ASC LIMIT` as an `Index Scan ... Limit` that stops
    // after the cap, rather than sorting the whole table first.
    // Top-level only: this dashboard lists top-level communities, and each
    // space appears under its parent on the admin detail.
    const allCommunities = await this.communities.find({
      where: TOP_LEVEL_WHERE,
      order: { createdAt: 'ASC' },
      take: MAX_LISTED_COMMUNITIES,
    });
    const communitiesTruncated =
      allCommunities.length === MAX_LISTED_COMMUNITIES;
    if (communitiesTruncated) {
      this.logger.warn(
        `listCommunities truncated at ${MAX_LISTED_COMMUNITIES} communities — the admin dashboard is no longer showing every community on the platform.`,
      );
    }
    if (!allCommunities.length) return { items: [], truncated: false };

    const now = new Date();
    // The member and activity windows do not depend on the report scope, so
    // both loads are started together and joined inside `aggregatesForMany`
    // rather than run as two serial round trips.
    const reportScopePromise = this.loadReportScope(allCommunities);
    const aggregatesByCommunityId = await this.aggregatesForMany(
      allCommunities,
      now,
      reportScopePromise,
    );
    // Already resolved by the `Promise.all` inside `aggregatesForMany` above —
    // awaiting the same promise a second time just reads its cached result,
    // it does not re-run the query.
    const { truncated: reportsTruncated } = await reportScopePromise;

    const communityCards = allCommunities.map((community) =>
      toAdminCommunityCard(
        community,
        aggregatesByCommunityId.get(community.id) ?? emptyCommunityAggregates(),
      ),
    );

    // Flagged communities sort to the top as a group (worst health first
    // within it); everything else follows, also worst-first. Sorting on raw
    // healthScore alone would put a brand-new, unflagged community — whose
    // score is naturally low simply for lack of accumulated activity — above
    // established communities with a real, open incident. Being flagged and
    // being sorted-to-top are separate decisions; this keeps them in sync.
    communityCards.sort((firstCard, secondCard) => {
      if (firstCard.needsSupport !== secondCard.needsSupport) {
        return firstCard.needsSupport ? -1 : 1;
      }
      return firstCard.healthScore - secondCard.healthScore;
    });
    return {
      items: communityCards,
      truncated: communitiesTruncated || reportsTruncated,
    };
  }

  /**
   * `isPlatformStaffReader` is the caller's account TIER (Moderator/Admin),
   * separate from whether they were let through the gate: since OPS-03 this
   * controller also opens on the additive `communities` grant, and the
   * `scopedQueue` this builds carries `Report.detail`, the reporter's own
   * free-text account of what happened. That is private report content, which
   * `staff-roles.registry.ts` promises no grant reaches, so it is withheld from
   * a grant holder. See `AdminCommunityQueueItemDTO`.
   *
   * Every internal caller below is an admin-only override (each carries an
   * empty `@StaffRoles()` on its route) and so passes `true`; only the two
   * grant-reachable entry points, `GET /admin/communities/:slug` and
   * `PATCH /admin/communities/:slug`, pass the real tier down from the request.
   */
  async getCommunity(
    slug: string,
    isPlatformStaffReader: boolean,
    viewerUserId?: string,
  ): Promise<AdminCommunityDetailDTO> {
    const community = await this.communities.findOne({ where: { slug } });
    if (!community) {
      throw communityRefusal('COMMUNITY_NOT_FOUND');
    }

    const now = new Date();
    const reportScopePromise = this.loadReportScope([community]);
    const [
      aggregatesByCommunityId,
      moderators,
      reportScope,
      parentSummary,
      subcommunitySummaries,
    ] = await Promise.all([
      this.aggregatesForMany([community], now, reportScopePromise),
      this.moderatorsFor(community.id),
      reportScopePromise,
      this.loadParentSummary(community),
      this.loadSubcommunitySummaries(community.id),
    ]);

    // SEC-31: the reports about the viewing staff member leave their copy of
    // the queue; see `reportIdsAboutViewer`.
    const scopedQueue = this.scopedQueueFor(
      community,
      reportScope,
      now,
      isPlatformStaffReader,
    );
    const reportIdsAboutViewer = viewerUserId
      ? await this.reportIdsAboutViewer(
          reportScope.reports.filter((report) =>
            scopedQueue.some((queueItem) => queueItem.id === report.id),
          ),
          viewerUserId,
        )
      : new Set<string>();

    return toAdminCommunityDetail(
      community,
      aggregatesByCommunityId.get(community.id) ?? emptyCommunityAggregates(),
      moderators,
      scopedQueue.filter(
        (queueItem) => !reportIdsAboutViewer.has(queueItem.id),
      ),
      reportScope.truncated,
      parentSummary,
      subcommunitySummaries,
    );
  }

  /** The space's parent, present only when this community is a space
   *  (`Community.parentId` set); null for a top-level community. */
  private async loadParentSummary(
    community: Community,
  ): Promise<{ slug: string; name: string } | null> {
    if (!community.parentId) return null;
    const parent = await this.communities.findOne({
      where: { id: community.parentId },
      select: { slug: true, name: true },
    });
    if (!parent) return null;
    return { slug: parent.slug, name: parent.name };
  }

  /** Every space open under this community, oldest first, with each space's
   *  own member count loaded through the same grouped-count query
   *  `aggregatesForMany` uses for the parent's own `memberCount`. Always
   *  empty for a space itself, which cannot host spaces of its own. */
  private async loadSubcommunitySummaries(
    communityId: string,
  ): Promise<AdminCommunitySpaceDTO[]> {
    const spaces = await this.communities.find({
      where: { parentId: communityId },
      order: { createdAt: 'ASC' },
      select: { id: true, slug: true, name: true, accessTier: true },
    });
    if (!spaces.length) return [];
    const memberCountRows = await this.loadMemberCounts(
      spaces.map((space) => space.id),
    );
    const memberCountBySpaceId = new Map<string, number>(
      memberCountRows.map((row) => [row.communityId, Number(row.count)]),
    );
    return spaces.map((space) => ({
      slug: space.slug,
      name: space.name,
      accessTier: space.accessTier,
      memberCount: memberCountBySpaceId.get(space.id) ?? 0,
    }));
  }

  /**
   * The governance audit trail for one community — every role change,
   * removal, ownership transfer, archive/unarchive, freeze/unfreeze, settings
   * diff and owner auto-promotion, newest first.
   *
   * `community_governance_log` was write-only until BE-COM-15: every action
   * was persisted and nothing anywhere read it, so "who removed me?" / "who
   * unfroze this?" could only be answered with direct database access. This
   * is that read path.
   *
   * Actor and target names are resolved through one batched `MemberLookup`
   * per page (never one lookup per row), and only ever as a compact
   * `MemberRef`-derived shape — no `User`/`Profile` row is returned. A
   * `null` actor/target is a system-driven action or someone who has since
   * erased their account; the entry itself deliberately survives them.
   *
   * `isPlatformStaffReader` is the caller's account tier. A caller who reached
   * this on the `communities` grant gets the same allowlisted `details` the
   * community's own moderators read instead of the raw `metadata` jsonb, which
   * on a ban entry carries the sanction itself (`banReason`, `bannedByUserId`).
   * See `toAdminGovernanceLogEntry`.
   */
  async getGovernanceLog(
    slug: string,
    query: ListAdminCommunityGovernanceLogQuery,
    isPlatformStaffReader: boolean,
  ): Promise<Paginated<AdminGovernanceLogEntryDTO>> {
    const community = await this.communities.findOne({ where: { slug } });
    if (!community) {
      throw communityRefusal('COMMUNITY_NOT_FOUND');
    }

    const queryBuilder = this.governanceLog.entriesForCommunity(community.id);
    if (query.action) {
      queryBuilder.andWhere('entry.action = :action', { action: query.action });
    }

    return paginate(queryBuilder, normalizePage(query.page), async (rows) => {
      const memberIds = [
        ...new Set(
          rows
            .flatMap((row) => [row.actorUserId, row.targetUserId])
            .filter((userId): userId is string => userId !== null),
        ),
      ];
      const memberRefs = await new MemberLookup(this.profiles).byUserIds(
        memberIds,
        { inactive: 'include' },
      );
      return rows.map((row) =>
        toAdminGovernanceLogEntry(row, memberRefs, isPlatformStaffReader),
      );
    });
  }

  /**
   * Update a community's safety-policy settings. Only the fields present on the
   * DTO are written, so a partial PATCH from a single toggle leaves the others
   * untouched. Returns the freshly rebuilt admin detail (via `getCommunity`) so
   * the caller renders from authoritative state — health/queue included —
   * rather than a hand-patched copy.
   */
  async updateSettings(
    slug: string,
    dto: UpdateAdminCommunitySettingsDto,
    actorUserId: string,
    isPlatformStaffReader: boolean,
  ): Promise<AdminCommunityDetailDTO> {
    const community = await this.communities.findOne({ where: { slug } });
    if (!community) {
      throw communityRefusal('COMMUNITY_NOT_FOUND');
    }
    // Field-by-field diff, captured before the assignments below. These three
    // toggles used to change with nothing recorded anywhere (BE-COM-19), even
    // though the neighbouring freeze/archive/reassign-owner overrides all
    // write a governance-log row — and `requiresSecondVouch` in particular
    // changes who can join the community at all.
    // A space never hosts spaces of its own (one level deep) and is never
    // featured (the featured flag stays false on a space, per the
    // subcommunities spec). Both are refused with the one 409 code
    // `POST /communities/:slug/subcommunities` gives a parent that does not
    // allow spaces, so the admin client branches on a single code. Featuring
    // a space would also clear the real featured community while
    // `getFeatured` filters spaces out, leaving Discover without its hero.
    // Turning either switch off is always allowed; turning
    // `allowsSubcommunities` off leaves any spaces already open in place,
    // since it only gates the CREATE check in `SubcommunitiesService.create`.
    if (
      community.parentId !== null &&
      (dto.isFeatured === true || dto.allowsSubcommunities === true)
    ) {
      throw new ConflictException({
        message: 'A space cannot be featured or host spaces of its own',
        code: SUBCOMMUNITIES_NOT_ALLOWED_CODE,
      });
    }
    // A book club never hosts spaces and is never featured. The hub hero lists
    // communities only, so featuring a book club would clear the real featured
    // row and leave Discover without its hero. This one door also covers the
    // space-request Approve button, which runs through this method. Turning
    // either switch off stays allowed.
    if (isBookClub(community) && dto.allowsSubcommunities === true) {
      throw bookClubNoSpacesError();
    }
    if (isBookClub(community) && dto.isFeatured === true) {
      throw bookClubCannotBeFeaturedError();
    }
    const changes: Record<string, { from: boolean; to: boolean }> = {};
    if (
      dto.requiresSecondVouch !== undefined &&
      dto.requiresSecondVouch !== community.requiresSecondVouch
    ) {
      changes.requiresSecondVouch = {
        from: community.requiresSecondVouch,
        to: dto.requiresSecondVouch,
      };
    }
    if (
      dto.autoFreezeOnReports !== undefined &&
      dto.autoFreezeOnReports !== community.autoFreezeOnReports
    ) {
      changes.autoFreezeOnReports = {
        from: community.autoFreezeOnReports,
        to: dto.autoFreezeOnReports,
      };
    }
    if (
      dto.isFeatured !== undefined &&
      dto.isFeatured !== community.isFeatured
    ) {
      changes.isFeatured = { from: community.isFeatured, to: dto.isFeatured };
    }
    if (
      dto.allowsSubcommunities !== undefined &&
      dto.allowsSubcommunities !== community.allowsSubcommunities
    ) {
      changes.allowsSubcommunities = {
        from: community.allowsSubcommunities,
        to: dto.allowsSubcommunities,
      };
    }
    if (dto.requiresSecondVouch !== undefined) {
      community.requiresSecondVouch = dto.requiresSecondVouch;
    }
    if (dto.autoFreezeOnReports !== undefined) {
      community.autoFreezeOnReports = dto.autoFreezeOnReports;
    }
    if (dto.isFeatured !== undefined) {
      community.isFeatured = dto.isFeatured;
    }
    if (dto.allowsSubcommunities !== undefined) {
      community.allowsSubcommunities = dto.allowsSubcommunities;
    }
    if (dto.isFeatured === true) {
      // `isFeatured` is a platform-wide singleton (only ever one `true` row)
      // — clear every other featured community in the same transaction as
      // the save below, so a concurrent read never briefly sees two.
      await this.dataSource.transaction(async (manager) => {
        await manager.update(
          Community,
          { isFeatured: true, id: Not(community.id) },
          { isFeatured: false },
        );
        await manager.save(community);
      });
    } else {
      await this.communities.save(community);
    }
    // Only when something actually moved — a PATCH that re-sends the current
    // values is a no-op and does not belong in the trail.
    if (Object.keys(changes).length) {
      await this.governanceLog.log({
        communityId: community.id,
        actorUserId,
        action: GovernanceLogAction.SettingsChanged,
        metadata: { adminOverride: true, changes },
      });
    }
    // Both the queue's Approve button and this switch land here, so either
    // one closes an open space request. Runs on a re-sent `true` as well, so
    // a request left open by an earlier failure still closes. A failure here
    // leaves the switch on and the request open, which the next save closes.
    if (dto.allowsSubcommunities === true) {
      try {
        await this.spaceRequestApprovals.closeOpenAsApproved(
          community,
          actorUserId,
        );
      } catch (error) {
        this.logger.error(
          `Could not close the open space request for ${community.slug}: ${String(error)}`,
        );
      }
    }
    return this.getCommunity(slug, isPlatformStaffReader, actorUserId);
  }

  /**
   * `POST /admin/communities/:slug/freeze` — freeze a community regardless of
   * who owns/moderates it (or whether it has an owner at all). This is the
   * admin override `CommunityAutoFreezeService`'s system-triggered freeze and
   * `CommunitiesService.unfreeze` (owner/mod-only lift) don't cover: there is
   * no member-facing "freeze on demand" endpoint, and unlike `unfreeze`, this
   * never checks roster role — the whole point is to work when the owner/mods
   * can't be trusted or reached.
   *
   * Idempotent: freezing an already-frozen community is a no-op 200 (the
   * first `frozen_at` timestamp stands) — same conditional-UPDATE race-safety
   * pattern as `CommunityAutoFreezeService.maybeFreeze` (`WHERE frozen_at IS
   * NULL`), so two concurrent freezes can't double-write, and a governance-log
   * entry is only written when this call is the one that actually changed the
   * state.
   *
   * On a parent, the freeze cascades onto every live space in the same
   * transaction as the parent's own write, mirroring
   * `CommunitiesService.freeze`'s own cascade, so a space is never left open
   * under a parent an admin just paused. A space carries no spaces of its
   * own, so the cascade is skipped when `community.parentId` is set.
   */
  async freeze(
    slug: string,
    actorUserId: string,
  ): Promise<AdminCommunityDetailDTO> {
    const community = await this.communities.findOne({ where: { slug } });
    if (!community) {
      throw communityRefusal('COMMUNITY_NOT_FOUND');
    }

    const { result, frozenSpaceIds } = await this.dataSource.transaction(
      async (manager: EntityManager) => {
        const freezeResult = await manager
          .getRepository(Community)
          .createQueryBuilder()
          .update(Community)
          // Stamped `manual`: a platform-staff freeze is a human decision, and
          // `CommunitiesService.unfreeze`'s automatic-freeze gate (BE-COM-04)
          // exists to stop a community's own owner clearing MODERATION's
          // freeze; an admin can always lift one here. `frozenByUserId` records the staff member who froze it,
          // matching what `CommunitiesService.freeze` stamps on the
          // owner/mod path. No `frozenNote`: the member-facing note is
          // written by a community's own moderators, and platform staff
          // explaining a takedown to the roster is a different decision
          // that belongs to the moderation surface.
          .set({
            frozenAt: () => 'now()',
            frozenReason: CommunityFrozenReason.Manual,
            frozenByUserId: actorUserId,
          })
          .where('id = :id AND frozen_at IS NULL', { id: community.id })
          .execute();
        const spaceIds =
          freezeResult.affected && !community.parentId
            ? await this.subcommunityCascade.freezeSpaces(
                manager,
                community.id,
                actorUserId,
              )
            : [];
        return { result: freezeResult, frozenSpaceIds: spaceIds };
      },
    );

    if (result.affected) {
      await this.governanceLog.log({
        communityId: community.id,
        actorUserId,
        action: GovernanceLogAction.Frozen,
        metadata: { adminOverride: true },
      });
      for (const spaceId of frozenSpaceIds) {
        await this.governanceLog.log({
          communityId: spaceId,
          actorUserId,
          action: GovernanceLogAction.Frozen,
          metadata: { adminOverride: true, reason: 'parent_frozen' },
        });
      }
    }

    // Admin-only override (empty `@StaffRoles()` on the route), so the caller
    // is always platform staff and reads the full detail.
    return this.getCommunity(slug, true, actorUserId);
  }

  /**
   * `POST /admin/communities/:slug/unfreeze` — lift a freeze regardless of
   * who owns/moderates the community. `CommunitiesService.unfreeze` already
   * covers the normal path (an owner/mod lifting it themselves); this is the
   * override for when they can't or won't — no roster role is checked here.
   *
   * Idempotent, same conditional-UPDATE pattern as `freeze` in reverse
   * (`WHERE frozen_at IS NOT NULL`): unfreezing a community that isn't frozen
   * is a no-op 200, and the governance log only gets an entry when this call
   * actually lifted something.
   *
   * On a parent, the lift cascades onto every space this same freeze paused,
   * in the same transaction as the parent's own write, mirroring
   * `CommunitiesService.unfreeze`. A space carries no spaces of its own, so
   * the cascade is skipped when `community.parentId` is set.
   */
  async unfreeze(
    slug: string,
    actorUserId: string,
  ): Promise<AdminCommunityDetailDTO> {
    const community = await this.communities.findOne({ where: { slug } });
    if (!community) {
      throw communityRefusal('COMMUNITY_NOT_FOUND');
    }

    const { result, unfrozenSpaceIds } = await this.dataSource.transaction(
      async (manager: EntityManager) => {
        const unfreezeResult = await manager
          .getRepository(Community)
          .createQueryBuilder()
          .update(Community)
          // The override path: no roster role and no open-report condition.
          // This is deliberately the escape hatch `CommunitiesService.unfreeze`
          // points an owner at when its own automatic-freeze gate (BE-COM-04)
          // holds. Clears the whole freeze, `frozenNote`/`frozenByUserId`
          // included. Leaving those behind would strand a stale explanation
          // on the row, ready to reappear the next time the community is
          // frozen for an unrelated reason. Mirrors
          // `CommunitiesService.unfreeze`.
          .set({
            frozenAt: null,
            frozenReason: null,
            frozenNote: null,
            frozenByUserId: null,
          })
          .where('id = :id AND frozen_at IS NOT NULL', { id: community.id })
          .execute();
        const spaceIds =
          unfreezeResult.affected && !community.parentId
            ? await this.subcommunityCascade.unfreezeSpaces(
                manager,
                community.id,
              )
            : [];
        return { result: unfreezeResult, unfrozenSpaceIds: spaceIds };
      },
    );

    if (result.affected) {
      await this.governanceLog.log({
        communityId: community.id,
        actorUserId,
        action: GovernanceLogAction.Unfrozen,
        metadata: { adminOverride: true },
      });
      for (const spaceId of unfrozenSpaceIds) {
        await this.governanceLog.log({
          communityId: spaceId,
          actorUserId,
          action: GovernanceLogAction.Unfrozen,
          metadata: { adminOverride: true, reason: 'parent_unfrozen' },
        });
      }
    }

    // Admin-only override (empty `@StaffRoles()` on the route), so the caller
    // is always platform staff and reads the full detail.
    return this.getCommunity(slug, true, actorUserId);
  }

  /**
   * `POST /admin/communities/:slug/archive` — archive a community regardless
   * of its ownership state. `CommunitiesService.archive` sets the very same
   * `archivedAt` column but is OWNER-ONLY (`assertOwner`), which an ownerless
   * community (`Community.ownerId === null`, pending `needsOwnerReviewAt`
   * review) can never satisfy — there would be no lever left to take such a
   * community down at all. Reimplemented here directly against the
   * repository rather than calling that method, precisely to skip its
   * authorization check.
   *
   * Idempotent, same conditional-UPDATE shape as `freeze`/`unfreeze`: an
   * already-archived community is a no-op 200 (the first `archivedAt`
   * stands), and the governance log only gets an entry when this call is the
   * one that actually archived it. Reversible via `unarchive` below
   * (COM-18) — archiving a community is no longer a one-way door.
   *
   * On a parent, the archive cascades onto every live space in the same
   * transaction as the parent's own write, stamped `archivedWithParent` so
   * `unarchive` restores exactly those, mirroring
   * `CommunitiesService.archive`'s own cascade. A space carries no spaces of
   * its own, so the cascade is skipped when `community.parentId` is set.
   */
  async archive(
    slug: string,
    actorUserId: string,
  ): Promise<AdminCommunityDetailDTO> {
    const community = await this.communities.findOne({ where: { slug } });
    if (!community) {
      throw communityRefusal('COMMUNITY_NOT_FOUND');
    }

    // Computed once in the app and shared with the cascade below, so every
    // space archived alongside the parent carries the exact same
    // `archivedAt` timestamp as the parent itself.
    const archivedAt = new Date();
    const { result, archivedSpaceIds } = await this.dataSource.transaction(
      async (manager: EntityManager) => {
        const archiveResult = await manager
          .getRepository(Community)
          .createQueryBuilder()
          .update(Community)
          .set({ archivedAt })
          .where('id = :id AND archived_at IS NULL', { id: community.id })
          .execute();
        const spaceIds =
          archiveResult.affected && !community.parentId
            ? await this.subcommunityCascade.archiveSpaces(
                manager,
                community.id,
                archivedAt,
              )
            : [];
        return { result: archiveResult, archivedSpaceIds: spaceIds };
      },
    );

    if (result.affected) {
      await this.governanceLog.log({
        communityId: community.id,
        actorUserId,
        action: GovernanceLogAction.Archived,
        metadata: { adminOverride: true },
      });
      for (const spaceId of archivedSpaceIds) {
        await this.governanceLog.log({
          communityId: spaceId,
          actorUserId,
          action: GovernanceLogAction.Archived,
          metadata: {
            adminOverride: true,
            reason: 'parent_archived',
            parentId: community.id,
          },
        });
      }
    }

    // Admin-only override (empty `@StaffRoles()` on the route), so the caller
    // is always platform staff and reads the full detail.
    return this.getCommunity(slug, true, actorUserId);
  }

  /**
   * `POST /admin/communities/:slug/unarchive` — reverse an archive regardless
   * of the community's ownership state (COM-18: archiving used to be a
   * one-way door even for admins). Same conditional-UPDATE shape as `archive`
   * in reverse (`WHERE archived_at IS NOT NULL`): unarchiving a community that
   * isn't archived is a no-op 200, and the governance log only gets an entry
   * when this call actually lifted the archive.
   *
   * On a parent, the lift cascades onto every space `archive` took down with
   * it (`archivedWithParent`), in the same transaction as the parent's own
   * write, mirroring `SubcommunityCascadeService.unarchiveSpaces`. A space
   * that archived itself independently is left alone, and a space carries no
   * spaces of its own, so the cascade is skipped when `community.parentId`
   * is set.
   */
  async unarchive(
    slug: string,
    actorUserId: string,
  ): Promise<AdminCommunityDetailDTO> {
    const community = await this.communities.findOne({ where: { slug } });
    if (!community) {
      throw communityRefusal('COMMUNITY_NOT_FOUND');
    }

    const { result, unarchivedSpaceIds } = await this.dataSource.transaction(
      async (manager: EntityManager) => {
        const unarchiveResult = await manager
          .getRepository(Community)
          .createQueryBuilder()
          .update(Community)
          .set({ archivedAt: null })
          .where('id = :id AND archived_at IS NOT NULL', { id: community.id })
          .execute();
        const spaceIds =
          unarchiveResult.affected && !community.parentId
            ? await this.subcommunityCascade.unarchiveSpaces(
                manager,
                community.id,
              )
            : [];
        return { result: unarchiveResult, unarchivedSpaceIds: spaceIds };
      },
    );

    if (result.affected) {
      await this.governanceLog.log({
        communityId: community.id,
        actorUserId,
        action: GovernanceLogAction.Unarchived,
        metadata: { adminOverride: true },
      });
      for (const spaceId of unarchivedSpaceIds) {
        await this.governanceLog.log({
          communityId: spaceId,
          actorUserId,
          action: GovernanceLogAction.Unarchived,
          metadata: { adminOverride: true, reason: 'parent_unarchived' },
        });
      }
    }

    // Admin-only override (empty `@StaffRoles()` on the route), so the caller
    // is always platform staff and reads the full detail.
    return this.getCommunity(slug, true, actorUserId);
  }

  /**
   * `POST /admin/communities/:slug/reassign-owner` — hand ownership to any
   * roster member, admin override of `CommunitiesService.offerOwnership`.
   * That method is CURRENT-OWNER-ONLY (`assertOwner`) and therefore can never
   * run on the exact case this endpoint exists for: a community with NO
   * current owner (`ownerId === null`) — there is no owner to be the actor.
   * Reimplemented here directly against the repositories, in a transaction
   * mirroring `CommunitiesService.swapOwnerWithin`'s three-write shape (new owner's roster row
   * -> `owner`, `Community.ownerId` -> the target, previous owner's roster
   * row -> `mod` if one existed), plus clearing `needsOwnerReviewAt` — the
   * flag this endpoint is the intended way to resolve.
   *
   *  - Target must already be on this community's roster: 404
   *    `COMMUNITY_MEMBER_NOT_ON_ROSTER` otherwise, and 404
   *    `COMMUNITY_MEMBER_ACCOUNT_INACTIVE` for a slug with no active account
   *    (a reassignment is a promotion of an existing member, never a way to
   *    force someone onto the roster).
   *  - The house account can never become an owner — mirrors
   *    `offerOwnership`'s same guardrail.
   *  - Idempotent: reassigning to the member who already owns the community
   *    is a no-op that skips both the write and the governance-log entry.
   */
  async reassignOwner(
    slug: string,
    actorUserId: string,
    memberSlug: string,
  ): Promise<AdminCommunityDetailDTO> {
    const community = await this.communities.findOne({ where: { slug } });
    if (!community) {
      throw communityRefusal('COMMUNITY_NOT_FOUND');
    }

    const targetUserId = await new MemberLookup(this.profiles).userIdForSlug(
      memberSlug,
    );
    if (!targetUserId) {
      throw communityMemberAccountInactiveError();
    }
    const targetMembership = await this.communityMembers.findOne({
      where: { communityId: community.id, userId: targetUserId },
    });
    if (!targetMembership) {
      throw communityMemberNotOnRosterError();
    }

    const previousOwnerId = community.ownerId;
    if (previousOwnerId === targetUserId) {
      // Already the owner — nothing to change, nothing to log.
      // Admin-only override (empty `@StaffRoles()` on the route), so the
      // caller is always platform staff and reads the full detail.
      return this.getCommunity(slug, true, actorUserId);
    }

    const targetUser = await this.users.findOne({
      where: { id: targetUserId },
      select: { id: true, isSystem: true },
    });
    if (targetUser?.isSystem) {
      throw communityRefusal('COMMUNITY_OWNER_HOUSE_ACCOUNT');
    }

    await this.dataSource.transaction(async (manager) => {
      const communitiesRepo = manager.getRepository(Community);
      const membersRepo = manager.getRepository(CommunityMember);

      await communitiesRepo.update(community.id, {
        ownerId: targetUserId,
        needsOwnerReviewAt: null,
      });

      targetMembership.role = RosterRole.Owner;
      await membersRepo.save(targetMembership);

      // Outgoing owner (if any) stays on the roster, demoted to mod — guarded
      // on the row still reading `owner` so this can't double-demote
      // something already moved by a concurrent call. Mirrors
      // `CommunitiesService.swapOwnerWithin`.
      if (previousOwnerId) {
        const previousOwnerMembership = await membersRepo.findOne({
          where: { communityId: community.id, userId: previousOwnerId },
        });
        if (
          previousOwnerMembership &&
          previousOwnerMembership.role === RosterRole.Owner
        ) {
          previousOwnerMembership.role = RosterRole.Mod;
          await membersRepo.save(previousOwnerMembership);
        }
      }
    });

    await this.governanceLog.log({
      communityId: community.id,
      actorUserId,
      action: GovernanceLogAction.OwnershipTransferred,
      targetUserId,
      metadata: { adminOverride: true, previousOwnerId },
    });

    // Admin-only override (empty `@StaffRoles()` on the route), so the caller
    // is always platform staff and reads the full detail.
    return this.getCommunity(slug, true, actorUserId);
  }

  /**
   * `DELETE /admin/communities/:slug/members/:memberSlug` — remove any
   * roster member outright, admin override of the fact that
   * `AdminCommunityModeratorsService` can only ever move someone between
   * `member` and `mod`, never off the roster entirely. Lives here rather than
   * on `AdminCommunityModeratorsController` because that controller's
   * `@Controller('admin/communities/:slug/moderators')` prefix would force
   * the route under `.../moderators/members/:memberSlug`; this controller's
   * bare `admin/communities` prefix is what makes the intended
   * `:slug/members/:memberSlug` path possible, and it's already admin-only
   * (no `@Roles` override needed, unlike the moderators controller, whose
   * class-level `@Roles` also admits `Moderator`).
   *
   * Deliberately not a call into `CommunitiesService.removeMember`: that
   * method's authorization (self-removal, or `assertOwnerOrMod`) is the wrong
   * shape for an admin actor, who is typically on neither the roster nor the
   * mod team of the community they're moderating from the platform side.
   *
   *  - 404 `COMMUNITY_MEMBER_NOT_ON_ROSTER` if `memberSlug` is not on this
   *    community's roster, and 404 `COMMUNITY_MEMBER_ACCOUNT_INACTIVE` if no
   *    active account answers to it. Staff see both causes apart; the
   *    community route answers both with the roster code.
   *  - 400 if the target is the owner — same "the owner cannot be removed"
   *    guardrail `removeMember` enforces, worded identically. An admin who
   *    needs the owner gone reassigns ownership first (`reassignOwner`), then
   *    removes the now-demoted-to-mod former owner if that's still wanted.
   *
   * On a parent, the removal ends the member's place in every space of that
   * parent too, in the same transaction as the roster row's own delete, the
   * same cascade `CommunitiesService.removeMember` runs. A space they owned
   * passes to the parent's owner through
   * `SubcommunityCascadeService.removeParentMemberFromSpaces`, so every space
   * keeps an accountable owner. A space carries no spaces of its own, so the
   * cascade is skipped when `community.parentId` is set.
   *
   * The removed member is always told (PRD-413): a bell naming the community,
   * and no actor, so the member's block list cannot suppress it and the admin
   * is never named. It is a platform action, so it reaches them the way any
   * other platform decision does.
   *
   * Barring the return is the admin's explicit choice (`shouldBarReturn`,
   * from `barReturn=true`), and absent it the member stays free to rejoin,
   * which is what this route always did. The bar it writes is permanent from
   * the start. A community moderator's permanent bar waits for a second
   * signature (`CommunitiesService.barReturn`); this one needs none, because
   * the actor is platform staff answering for the whole platform, which is
   * the check a second community signatory stands in for.
   */
  async removeMember(
    slug: string,
    actorUserId: string,
    memberSlug: string,
    options: { shouldBarReturn?: boolean } = {},
  ): Promise<void> {
    const community = await this.communities.findOne({ where: { slug } });
    if (!community) {
      throw communityRefusal('COMMUNITY_NOT_FOUND');
    }

    const targetUserId = await new MemberLookup(this.profiles).userIdForSlug(
      memberSlug,
    );
    if (!targetUserId) {
      throw communityMemberAccountInactiveError();
    }
    const targetMembership = await this.communityMembers.findOne({
      where: { communityId: community.id, userId: targetUserId },
    });
    if (!targetMembership) {
      throw communityMemberNotOnRosterError();
    }

    if (targetMembership.role === RosterRole.Owner) {
      throw communityRefusal('COMMUNITY_OWNER_NOT_REMOVABLE');
    }

    const { removedSpaceIds, reassignedSpaceIds } =
      await this.dataSource.transaction(async (manager: EntityManager) => {
        await manager
          .getRepository(CommunityMember)
          .delete({ id: targetMembership.id });
        if (community.parentId) {
          return { removedSpaceIds: [], reassignedSpaceIds: [] };
        }
        return this.subcommunityCascade.removeParentMemberFromSpaces(
          manager,
          community,
          targetUserId,
        );
      });
    // Every roster row this removal deleted, the community's own and one per
    // space of it, so listeners (membership cards, the activity feed) retire
    // what hung off each. Same emission `CommunitiesService.removeMember`
    // makes.
    for (const communityId of [community.id, ...removedSpaceIds]) {
      this.eventEmitter.emit(COMMUNITY_MEMBER_LEFT, {
        communityId,
        userId: targetUserId,
      } satisfies CommunityMemberLeftEvent);
    }

    const ban = options.shouldBarReturn
      ? await this.writePermanentBar(community.id, actorUserId, targetUserId)
      : null;

    // One entry, under the action that describes what happened: a bar and a
    // plain removal differ in whether the person can come back, the same
    // split `CommunitiesService.removeMember` records.
    await this.governanceLog.log({
      communityId: community.id,
      actorUserId,
      action: ban
        ? GovernanceLogAction.MemberBanned
        : GovernanceLogAction.MemberRemoved,
      targetUserId,
      metadata: ban
        ? {
            adminOverride: true,
            banExpiresAt: ban.expiresAt?.toISOString() ?? null,
          }
        : { adminOverride: true },
    });
    for (const spaceId of reassignedSpaceIds) {
      await this.governanceLog.log({
        communityId: spaceId,
        actorUserId,
        action: GovernanceLogAction.OwnershipTransferred,
        targetUserId: community.ownerId,
        metadata: {
          adminOverride: true,
          reason: 'parent_cascade',
          previousOwnerId: targetUserId,
        },
      });
    }

    if (ban) {
      // The `mod_audit_logs` mirror `POST /appeals` resolves a target from, so
      // an admin bar can be appealed like a community one. Best effort inside
      // the helper: the removal has already committed.
      await this.governanceLog.logModerationAudit({
        actorUserId,
        action: COMMUNITY_BAN_AUDIT_ACTION,
        targetUserId,
        note: null,
        // Null for the permanent bar written here. A timed bar already on
        // file keeps its end date, so the record carries that one.
        duration: ban.expiresAt?.toISOString() ?? null,
      });
      await this.notifyMemberBanned(community, ban);
    } else {
      await this.notifyMemberRemoved(community, targetUserId);
    }
  }

  /**
   * Writes the permanent `community_bans` row an admin removal leaves behind
   * when `barReturn=true`, and hands back the row now in force. `ON CONFLICT
   * DO NOTHING` against the unique (community, user) index, so barring someone
   * already barred keeps the ban already on file, and that row is the one
   * read back, so the audit rows and the bell describe the terms the member
   * is actually serving.
   *
   * Emits `ACCOUNT_REMOVED` after the insert so ban evasion (TS-05) records
   * the correlation material, as `CommunitiesService.barReturn` does.
   */
  private async writePermanentBar(
    communityId: string,
    actorUserId: string,
    targetUserId: string,
  ): Promise<CommunityBan | null> {
    await this.bans
      .createQueryBuilder()
      .insert()
      .into(CommunityBan)
      .values({
        communityId,
        userId: targetUserId,
        bannedByUserId: actorUserId,
        reason: null,
        expiresAt: null,
        ruleIndex: null,
        ruleVersion: null,
        ruleText: null,
      })
      .orIgnore()
      .execute();

    const removed: AccountRemovedEvent = {
      userId: targetUserId,
      removalKind: RemovalKind.CommunityBan,
      communityId,
      removedAt: new Date(),
    };
    this.eventEmitter.emit(ACCOUNT_REMOVED, removed);

    return this.bans.findOne({ where: { communityId, userId: targetUserId } });
  }

  /**
   * Best-effort "you were removed" bell for an admin removal that leaves the
   * member free to rejoin. Same kind and field names the community-side
   * removal uses, with the community's name so the bell can say where. No
   * actor argument and no actor in the payload: see `removeMember`.
   */
  private async notifyMemberRemoved(
    community: Community,
    targetUserId: string,
  ): Promise<void> {
    try {
      await this.notifications.create(
        targetUserId,
        NotificationType.CommunityMemberRemoved,
        {
          source: 'community',
          communitySlug: community.slug,
          communityName: community.name,
        },
      );
    } catch (error) {
      this.logger.warn(
        `Removal notification failed for community ${community.id}: ${String(error)}`,
      );
    }
  }

  /**
   * Best-effort "you were removed and cannot rejoin" bell, sent in place of
   * the removal bell when the admin barred the return. Payload shape of
   * `CommunitiesService.notifyMemberBanned`, so one renderer reads both. No
   * actor argument and no actor in the payload: see `removeMember`.
   */
  private async notifyMemberBanned(
    community: Community,
    ban: CommunityBan,
  ): Promise<void> {
    try {
      await this.notifications.create(
        ban.userId,
        NotificationType.CommunityBanned,
        {
          source: 'community',
          communitySlug: community.slug,
          communityName: community.name,
          reason: ban.reason,
          expiresAt: ban.expiresAt?.toISOString() ?? null,
          ruleText: ban.ruleText,
          ruleIndex: ban.ruleIndex,
          ruleVersion: ban.ruleVersion,
        },
      );
    } catch (error) {
      this.logger.warn(
        `Ban notification failed for community ${community.id}: ${String(error)}`,
      );
    }
  }

  /**
   * Build the full aggregate set for every given community in a fixed number
   * of queries: member counts, the 56-day post and reply activity windows,
   * the content-id maps that let reports be attributed, and the reports
   * themselves. Nothing here scales with the number of communities.
   *
   * `reportScopePromise` is taken unresolved on purpose: only the report
   * summary at the end needs it, so the caller can start it in parallel with
   * the member and activity queries issued here.
   */
  private async aggregatesForMany(
    communitiesInScope: Community[],
    now: Date,
    reportScopePromise: Promise<CommunityReportScope>,
  ): Promise<Map<string, CommunityAggregates>> {
    const aggregatesByCommunityId = new Map<string, CommunityAggregates>(
      communitiesInScope.map((community) => [
        community.id,
        {
          ...emptyCommunityAggregates(),
          communityAgeInDays: communityAgeInDaysFor(community.createdAt, now),
        },
      ]),
    );
    const communityIdsInScope = communitiesInScope.map(
      (community) => community.id,
    );
    // MINOR 2: no empty-`communityIdsInScope` guard here. `listCommunities`
    // already returns at its own `if (!allCommunities.length) return [];`
    // before this method is ever called, and `getCommunity` only ever calls
    // it with a one-element array — so this method is never invoked with an
    // empty scope, and `reportScopePromise` is always observed via the
    // `Promise.all` immediately below regardless.
    const [reportScope, memberCountRows, postActivityRows, replyActivityRows] =
      await Promise.all([
        reportScopePromise,
        this.loadMemberCounts(communityIdsInScope),
        this.loadPostActivity(communityIdsInScope, now),
        this.loadReplyActivity(communityIdsInScope, now),
      ]);

    for (const memberCountRow of memberCountRows) {
      const aggregates = aggregatesByCommunityId.get(
        memberCountRow.communityId,
      );
      if (aggregates) aggregates.memberCount = Number(memberCountRow.count);
    }

    const activeAuthorIdsByCommunityId = new Map<string, Set<string>>(
      communityIdsInScope.map((communityId) => [
        communityId,
        new Set<string>(),
      ]),
    );
    const oneWeekAgoMs = now.getTime() - WEEK_MS;

    for (const postActivityRow of postActivityRows) {
      const aggregates = aggregatesByCommunityId.get(
        postActivityRow.communityId,
      );
      if (!aggregates) continue;
      this.addToSparkline(aggregates.weeklyActivity, postActivityRow, now);
      if (postActivityRow.createdAt.getTime() >= oneWeekAgoMs) {
        aggregates.postsThisWeek += 1;
        activeAuthorIdsByCommunityId
          .get(postActivityRow.communityId)
          ?.add(postActivityRow.authorId);
      }
    }

    for (const replyActivityRow of replyActivityRows) {
      const aggregates = aggregatesByCommunityId.get(
        replyActivityRow.communityId,
      );
      if (!aggregates) continue;
      this.addToSparkline(aggregates.weeklyActivity, replyActivityRow, now);
      if (replyActivityRow.createdAt.getTime() >= oneWeekAgoMs) {
        activeAuthorIdsByCommunityId
          .get(replyActivityRow.communityId)
          ?.add(replyActivityRow.authorId);
      }
    }

    for (const [communityId, activeAuthorIds] of activeAuthorIdsByCommunityId) {
      const aggregates = aggregatesByCommunityId.get(communityId);
      if (aggregates) aggregates.activeThisWeek = activeAuthorIds.size;
    }

    // The buckets are filled newest-week-first above; the DTO contract is
    // oldest first.
    for (const aggregates of aggregatesByCommunityId.values()) {
      aggregates.weeklyActivity.reverse();
    }

    const reportTotalsByCommunityId = summariseReportsByCommunity(
      reportScope.reports,
      reportScope.communityIdBySubjectId,
      reportScope.slugToCommunityId,
      now,
    );
    for (const [communityId, reportTotals] of reportTotalsByCommunityId) {
      const aggregates = aggregatesByCommunityId.get(communityId);
      if (aggregates) this.applyReportTotals(aggregates, reportTotals);
    }

    return aggregatesByCommunityId;
  }

  /** Newest week is index 0 while filling; the caller reverses at the end. */
  private addToSparkline(
    weeklyActivity: number[],
    activityRow: CommunityActivityRow,
    now: Date,
  ): void {
    const weekIndex = Math.floor(
      (now.getTime() - activityRow.createdAt.getTime()) / WEEK_MS,
    );
    if (weekIndex < 0 || weekIndex >= SPARKLINE_WEEK_COUNT) return;
    weeklyActivity[weekIndex] = (weeklyActivity[weekIndex] ?? 0) + 1;
  }

  private applyReportTotals(
    aggregates: CommunityAggregates,
    reportTotals: CommunityReportTotals,
  ): void {
    aggregates.totalReportCount = reportTotals.totalReportCount;
    aggregates.openReportCount = reportTotals.openReportCount;
    aggregates.overdueOpenReportCount = reportTotals.overdueOpenReportCount;
    aggregates.severityWeightedOpenLoad = reportTotals.severityWeightedOpenLoad;
  }

  private loadMemberCounts(
    communityIdsInScope: string[],
  ): Promise<Array<{ communityId: string; count: string }>> {
    return this.communityMembers
      .createQueryBuilder('member')
      .select('member.community_id', 'communityId')
      .addSelect('COUNT(*)', 'count')
      .where('member.community_id IN (:...communityIdsInScope)', {
        communityIdsInScope,
      })
      .groupBy('member.community_id')
      .getRawMany<{ communityId: string; count: string }>();
  }

  /**
   * Posts created inside the sparkline window. `community_id IS NOT NULL`
   * guards against flat/global posts, which belong to no community and would
   * otherwise form a phantom NULL bucket.
   */
  private loadPostActivity(
    communityIdsInScope: string[],
    now: Date,
  ): Promise<CommunityActivityRow[]> {
    const sparklineWindowStart = new Date(now.getTime() - SPARKLINE_WINDOW_MS);
    return this.communityPosts
      .createQueryBuilder('post')
      .select('post.community_id', 'communityId')
      .addSelect('post.author_id', 'authorId')
      .addSelect('post.created_at', 'createdAt')
      .where('post.community_id IN (:...communityIdsInScope)', {
        communityIdsInScope,
      })
      .andWhere('post.community_id IS NOT NULL')
      .andWhere('post.created_at >= :sparklineWindowStart', {
        sparklineWindowStart,
      })
      .getRawMany<CommunityActivityRow>();
  }

  /** Replies carry no `communityId` of their own — they inherit it from the
   *  post they hang off, so the community filter joins through posts. */
  private loadReplyActivity(
    communityIdsInScope: string[],
    now: Date,
  ): Promise<CommunityActivityRow[]> {
    const sparklineWindowStart = new Date(now.getTime() - SPARKLINE_WINDOW_MS);
    return this.communityPostReplies
      .createQueryBuilder('reply')
      .innerJoin(CommunityPost, 'post', 'post.id = reply.post_id')
      .select('post.community_id', 'communityId')
      .addSelect('reply.author_id', 'authorId')
      .addSelect('reply.created_at', 'createdAt')
      .where('post.community_id IN (:...communityIdsInScope)', {
        communityIdsInScope,
      })
      .andWhere('post.community_id IS NOT NULL')
      .andWhere('reply.created_at >= :sparklineWindowStart', {
        sparklineWindowStart,
      })
      .getRawMany<CommunityActivityRow>();
  }

  /**
   * Everything needed to attribute reports to communities:
   *
   * - `communityIdBySubjectId` is keyed by EVERY `CommunityContentSubjectType`
   *   (post ids, reply ids and gathering-photo ids), as
   *   `summariseReportsByCommunity` requires — a map built from only some of
   *   the content tables silently drops the rest of the reports. The loaders
   *   below are assembled as a `Record` keyed by that union precisely so a new
   *   content subject type cannot be added to the fetch without a loader:
   *   `Record` refuses to compile with a member missing.
   * - `slugToCommunityId` resolves `community`-subject reports, whose
   *   `subjectId` is a slug rather than a content id.
   *
   * The join runs reports-first on purpose. Building the id map from the
   * content tables and handing the union to `subjectId: In(...)` made the
   * parameter list grow one bind parameter per post and per reply on the
   * platform; past 65535 of them Postgres rejects the statement outright
   * (`bind message has 65535 parameter formats but N parameters`), and it
   * dragged both content tables into the Node heap on every dashboard load.
   * Reports are the small set, so they are fetched first and only the subject
   * ids they actually reference are resolved — the parameter list is now
   * bounded by the number of community-scoped reports, not by content volume.
   */
  private async loadReportScope(
    communitiesInScope: Community[],
  ): Promise<CommunityReportScope> {
    const communityIdsInScope = communitiesInScope.map(
      (community) => community.id,
    );
    const slugToCommunityId = new Map<string, string>(
      communitiesInScope.map((community) => [community.slug, community.id]),
    );
    const communityIdBySubjectId = new Map<string, string>();

    // Never joined against `reporterId`: it is nullable by design (account
    // erasure NULLs it while keeping the report), so an inner join would
    // silently drop the reports of erased accounts.
    //
    // Projected to only the columns `scopedQueueFor` and
    // `summariseReportsByCommunity` actually read (MINOR 1): every post/reply/
    // community report on the platform is fetched on both admin endpoints —
    // `getCommunity(slug)` in particular pays this just to render one
    // community's queue — so pulling the full row (including `text detail`
    // and `jsonb evidence`) for every one of them is unnecessary weight.
    const reports = await this.reports
      .createQueryBuilder('report')
      .select([
        'report.id',
        'report.subjectType',
        'report.subjectId',
        'report.severity',
        'report.reasonCode',
        'report.detail',
        'report.status',
        'report.slaDueAt',
        'report.createdAt',
      ])
      .where('report.subjectType IN (:...subjectTypes)', {
        subjectTypes: COMMUNITY_SCOPED_SUBJECT_TYPES,
      })
      .orderBy('report.createdAt', 'DESC')
      .take(MAX_SCANNED_REPORTS)
      .getMany();
    const truncated = reports.length === MAX_SCANNED_REPORTS;
    if (truncated) {
      this.logger.warn(
        `loadReportScope truncated at ${MAX_SCANNED_REPORTS} reports — the admin community dashboard's report aggregates and queues are no longer counting every community-scoped report on the platform.`,
      );
    }

    // `community` reports carry a slug, resolved through `slugToCommunityId`;
    // every other community-scoped subject needs a content-id lookup. Non-UUID
    // subject ids are dropped before they can reach the
    // `post.id`/`reply.id`/`photo.id IN (...)` clauses below (CRITICAL) —
    // those are `uuid` columns, and a member can file a report with an
    // arbitrary string `subjectId` (see `UUID_RE`'s comment above). Dropping
    // them here is behaviour-preserving: a non-UUID string could never have
    // matched any of those ids anyway.
    const reportedContentIds = [
      ...new Set(
        reports
          .filter(
            (report) => report.subjectType !== ReportSubjectType.Community,
          )
          .map((report) => report.subjectId),
      ),
    ].filter((subjectId) => UUID_RE.test(subjectId));

    // `IN ()` is not valid SQL — with nothing to resolve, skip both queries.
    if (!reportedContentIds.length || !communityIdsInScope.length) {
      return { reports, communityIdBySubjectId, slugToCommunityId, truncated };
    }

    // Keyed by subject type rather than positionally: this is the object the
    // `communityIdBySubjectId` contract is enforced through, and a
    // `Record<CommunityContentSubjectType, ...>` missing a member is a compile
    // error rather than a community quietly under-counting its own queue.
    const contentIdLoadersBySubjectType: Record<
      CommunityContentSubjectType,
      Promise<CommunityContentIdRow[]>
    > = {
      [ReportSubjectType.Post]: this.loadPostCommunityIds(
        communityIdsInScope,
        reportedContentIds,
      ),
      [ReportSubjectType.Reply]: this.loadReplyCommunityIds(
        communityIdsInScope,
        reportedContentIds,
      ),
      [ReportSubjectType.EventPhoto]: this.loadPhotoCommunityIds(
        communityIdsInScope,
        reportedContentIds,
      ),
    };
    const contentIdRowGroups = await Promise.all(
      Object.values(contentIdLoadersBySubjectType),
    );

    for (const contentIdRow of contentIdRowGroups.flat()) {
      communityIdBySubjectId.set(
        contentIdRow.contentId,
        contentIdRow.communityId,
      );
    }

    return { reports, communityIdBySubjectId, slugToCommunityId, truncated };
  }

  /** Resolves reported post ids to their community. Subject ids that name a
   *  reply, a post outside the scope, or nothing at all simply do not match. */
  private loadPostCommunityIds(
    communityIdsInScope: string[],
    reportedContentIds: string[],
  ): Promise<CommunityContentIdRow[]> {
    return this.communityPosts
      .createQueryBuilder('post')
      .select('post.id', 'contentId')
      .addSelect('post.community_id', 'communityId')
      .where('post.id IN (:...reportedContentIds)', { reportedContentIds })
      .andWhere('post.community_id IN (:...communityIdsInScope)', {
        communityIdsInScope,
      })
      .andWhere('post.community_id IS NOT NULL')
      .getRawMany<CommunityContentIdRow>();
  }

  /**
   * TS-13: a reported photograph resolves to the community that hosts the
   * GATHERING whose album it is in (`events.community_id`).
   *
   * `innerJoin` and the `community_id IS NOT NULL` clause together mean a
   * photo from a gathering that belongs to no community resolves to nothing
   * and is dropped, which is the same answer `CommunityAutoFreezeService` and
   * `ModerationService.communityIdForReportSubject` give: the community has to
   * be the gathering's own, and is never inferred from the uploader's
   * memberships, which would put a report on the tally of a room that had
   * nothing to do with the event.
   *
   * Read through the shared `DataSource` rather than a repository, so no
   * events entity has to be registered on this module: the same scoped,
   * read-only, parameterized approach `ReportSubjectResolverService` takes to
   * the identical join.
   */
  private loadPhotoCommunityIds(
    communityIdsInScope: string[],
    reportedContentIds: string[],
  ): Promise<CommunityContentIdRow[]> {
    return this.dataSource
      .createQueryBuilder(EventPhoto, 'photo')
      .innerJoin(Gathering, 'gathering', 'gathering.id = photo.event_id')
      .select('photo.id', 'contentId')
      .addSelect('gathering.community_id', 'communityId')
      .where('photo.id IN (:...reportedContentIds)', { reportedContentIds })
      .andWhere('gathering.community_id IN (:...communityIdsInScope)', {
        communityIdsInScope,
      })
      .andWhere('gathering.community_id IS NOT NULL')
      .getRawMany<CommunityContentIdRow>();
  }

  /** Replies carry no community of their own, so a reported reply resolves to
   *  its PARENT POST's community via the join. */
  private loadReplyCommunityIds(
    communityIdsInScope: string[],
    reportedContentIds: string[],
  ): Promise<CommunityContentIdRow[]> {
    return this.communityPostReplies
      .createQueryBuilder('reply')
      .innerJoin(CommunityPost, 'post', 'post.id = reply.post_id')
      .select('reply.id', 'contentId')
      .addSelect('post.community_id', 'communityId')
      .where('reply.id IN (:...reportedContentIds)', { reportedContentIds })
      .andWhere('post.community_id IN (:...communityIdsInScope)', {
        communityIdsInScope,
      })
      .andWhere('post.community_id IS NOT NULL')
      .getRawMany<CommunityContentIdRow>();
  }

  private async moderatorsFor(
    communityId: string,
  ): Promise<AdminCommunityModeratorDTO[]> {
    const moderatorMembers = await this.communityMembers.find({
      where: { communityId, role: In(MODERATOR_ROLES) },
      order: { joinedAt: 'ASC' },
    });
    if (!moderatorMembers.length) return [];

    const memberLookup = new MemberLookup(this.profiles);
    const memberRefsByUserId = await memberLookup.byUserIds(
      moderatorMembers.map((moderatorMember) => moderatorMember.userId),
      { inactive: 'include' },
    );

    const moderators: AdminCommunityModeratorDTO[] = [];
    for (const moderatorMember of moderatorMembers) {
      const memberRef = memberRefsByUserId.get(moderatorMember.userId);
      if (!memberRef) {
        // A moderator with no profile row is exactly the anomaly this admin
        // surface exists to catch — dropping it silently would render the
        // community as unmoderated with no explanation.
        this.logger.warn(
          `Community ${communityId} has a ${moderatorMember.role} (user ${moderatorMember.userId}) with no profile row; omitting from the moderator list.`,
        );
        continue;
      }
      moderators.push(
        toAdminModerator(
          moderatorMember.userId,
          memberRef,
          adminModeratorRoleFor(moderatorMember.role),
          moderatorMember.joinedAt,
        ),
      );
    }
    return moderators;
  }

  /**
   * SEC-31: which of `reports` are about `viewerUserId`, the same rule
   * `ModerationService.isReportAboutActor` applies to the platform queue for
   * this queue's subject types (a post, a reply, an event photo): the
   * shared resolver's author, falling back to the filing-time snapshot when
   * the content is gone (`isSubjectBySnapshotOrAuthor`). Batched: one
   * resolver pass, plus one evidence read for the reports whose author the
   * resolver could not find (this scan projects `evidence` out).
   *
   * The resolver holds only the shared `DataSource` and no state, so it is
   * built here over this service's own `DataSource` and adds no edge to the
   * module graph (`ModerationModule` keeps it private).
   */
  private async reportIdsAboutViewer(
    reports: Report[],
    viewerUserId: string,
  ): Promise<Set<string>> {
    const aboutViewer = new Set<string>();
    if (!reports.length) return aboutViewer;
    const resolutions = await new ReportSubjectResolverService(
      this.dataSource,
    ).resolveMany(reports);
    const unresolvedIds = reports
      .filter((report) => !resolutions.get(report.id)?.authorUserId)
      .map((report) => report.id);
    const evidenceById = new Map<string, unknown[] | null>();
    if (unresolvedIds.length) {
      const evidenceRows = await this.reports.find({
        where: { id: In(unresolvedIds) },
        select: { id: true, evidence: true },
      });
      for (const evidenceRow of evidenceRows) {
        evidenceById.set(evidenceRow.id, evidenceRow.evidence);
      }
    }
    for (const report of reports) {
      if (
        isSubjectBySnapshotOrAuthor(
          resolutions.get(report.id)?.authorUserId ?? null,
          evidenceById.get(report.id) ?? null,
          viewerUserId,
        )
      ) {
        aboutViewer.add(report.id);
      }
    }
    return aboutViewer;
  }

  /** That community's open reports, newest first. `isPlatformStaffReader`
   *  decides whether the reporter's free text travels with them — see
   *  `AdminCommunityQueueItemDTO` and `getCommunity`. */
  private scopedQueueFor(
    community: Community,
    reportScope: CommunityReportScope,
    now: Date,
    isPlatformStaffReader: boolean,
  ): AdminCommunityQueueItemDTO[] {
    return reportScope.reports
      .filter((report) => {
        if (report.status !== ReportStatus.Open) return false;
        const communityId =
          report.subjectType === ReportSubjectType.Community
            ? reportScope.slugToCommunityId.get(report.subjectId)
            : reportScope.communityIdBySubjectId.get(report.subjectId);
        return communityId === community.id;
      })
      .sort(
        (firstReport, secondReport) =>
          secondReport.createdAt.getTime() - firstReport.createdAt.getTime(),
      )
      .map((report) => ({
        id: report.id,
        severity: report.severity,
        reasonCode: report.reasonCode,
        ...(isPlatformStaffReader ? { detail: report.detail } : {}),
        status: report.status,
        overdue: report.slaDueAt.getTime() < now.getTime(),
        createdAt: report.createdAt.toISOString(),
      }));
  }
}
