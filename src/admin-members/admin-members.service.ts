import {
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  USER_SESSION_REVOKED,
  UserSessionRevokedEvent,
} from '../chat/session.events';
import { OfficialMailboxSeatsService } from '../identities/official-mailbox-seats.service';
import { InjectRepository } from '@nestjs/typeorm';
import {
  DataSource,
  EntityManager,
  In,
  IsNull,
  MoreThan,
  Not,
  Or,
  Repository,
} from 'typeorm';
import {
  AmbassadorsService,
  CIRCLE_STAFF_ROLE,
} from '../ambassadors/ambassadors.service';
import { isUniqueViolation } from '../common/db-errors';
import {
  MUSIC_MANAGER_PRODUCER_ROLE,
  lockCohostSeatsForMember,
  removeHouseMusicCohostSeats,
} from '../events/house-music-events';
import {
  MUSIC_EVENT_AUDIT_ACTIONS,
  writeMusicEventAudit,
} from '../music-events/music-event-audit';
import { escapeLikeTerm } from '../common/like-escape';
import { toImageUrl } from '../common/image-url';
import {
  MemberLookup,
  MemberRef,
  toVisibleAvatarUrl,
} from '../common/member-ref';
import { DEFAULT_LIST_LIMIT } from '../common/pagination';
import {
  CommunityMember,
  RosterRole,
} from '../communities/entities/community-member.entity';
import { Community } from '../communities/entities/community.entity';
import { topLevelOnly } from '../communities/subcommunity-rules';
import { dropLeadAssignmentsOfUser } from '../leads/lead-assignee-access';
import { dropCulturalTaskAssignmentsOfUser } from '../cultural-production/cultural-task-assignee-access';
import { Invite, InviteStatus } from '../membership/entities/invite.entity';
import { ModAuditLog } from '../moderation/entities/mod-audit-log.entity';
import { promotionTargetRestricted } from '../moderation/enforcement-refusals';
import { isRestrictionInForce } from '../moderation/restriction-in-force';
import {
  Report,
  ReportStatus,
  ReportSubjectType,
} from '../reports/entities/report.entity';
import { foldedHaystack, foldedSearchTerm } from '../search/search-text';
import { Profile } from '../users/entities/profile.entity';
import { User, UserRole, UserStatus } from '../users/entities/user.entity';
import { UserStaffRole } from '../users/entities/user-staff-role.entity';
import {
  STAFF_ROLE_IDS,
  StaffRoleId,
  isStaffRoleId,
} from '../users/staff-roles.registry';
import { VouchService } from '../vouch/vouch.service';
import { UsersService } from '../users/users.service';
import { Vouch } from '../vouch/entities/vouch.entity';
import {
  initialsFor,
  toneFor,
  toAdminMemberCard,
  toAdminMemberDetail,
  toAdminMemberRole,
  toFlaggedMember,
  AdminMemberDetailDTO,
  AdminMemberInviteAccessDTO,
  AdminMemberListDTO,
  AdminMemberRoleDTO,
  AdminStaffGrantDTO,
  AdminStaffRoleHolderDTO,
  AdminStaffRosterRowDTO,
  FlaggedMemberDTO,
  VouchAvatarDTO,
  VouchGraphNodeDTO,
} from './admin-members-response';
import { SIGN_IN_EMAIL_VIEWED_ACTION } from './admin-identity-response';
import {
  AdminMembersSort,
  ListAdminMembersQuery,
} from './dto/list-admin-members.query';
import { staffRoleAuditNote } from './dto/staff-role-reason';

/** One page of the admin members list, everywhere this feature paginates. */
export const ADMIN_MEMBERS_PAGE_SIZE = 20;

/** `ModAuditLog.action` for `updateInviteAccess` (pause or turn back on a
 *  member's invites). `MOD_STAFF_ACTIONS` files it under "Staff & access"
 *  in the platform log. */
export const INVITE_ACCESS_CHANGED_ACTION = 'invite_access_changed';

/** The `filter: 'new'` window on `list()` — "joined in the last week". */
const NEW_MEMBER_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** The audit action the trust-network inspector's Cite writes
 *  (`AdminMemberModerationService.citeMember`). SEC-31 keeps it off the cited
 *  member's own page. */
const EVIDENCE_CITED_ACTION = 'evidence_cited';

/**
 * SEC-30: the staff grants a live socket is admitted by. Revoking one drops
 * the member's sockets so the handshake re-reads the grants: the magazine
 * desk presence gateway admits `magazine_editor`, the VJ gateway admits
 * `vj_operator`.
 */
const SOCKET_GATING_STAFF_ROLES: readonly StaffRoleId[] = [
  'magazine_editor',
  'vj_operator',
];

/** The `note` detail on each `music_event_cohost_removed` row written when a
 *  member's house Music co-host seats end because they became house staff:
 *  through the `music_manager_producer` grant, or through a move into the
 *  moderator or admin tier. */
const HOUSE_MUSIC_SEAT_END_DETAILS = {
  grant: 'seat ended by the music_manager_producer grant',
  staffTier: 'seat ended by a staff tier',
} as const;

type HouseMusicSeatEndDetail =
  (typeof HOUSE_MUSIC_SEAT_END_DETAILS)[keyof typeof HOUSE_MUSIC_SEAT_END_DETAILS];

/** What the `q` name search on `list()` matches against: the same folded
 *  vocabulary as member search, so accents never hide anyone. */
const ADMIN_MEMBERS_SEARCH_HAYSTACK = foldedHaystack('profile', [
  'first_name',
  'last_name',
  'slug',
  'pronouns',
]);

/** The ORDER BY columns for each roster sort. `list()` appends
 *  `profile.userId` after these as a unique tiebreaker, so two members with
 *  the same name or join date keep a stable order and paging with skip/take
 *  never shows one twice or drops one. */
const ADMIN_MEMBERS_SORT_COLUMNS: Record<
  AdminMembersSort,
  readonly (readonly [column: string, direction: 'ASC' | 'DESC'])[]
> = {
  name: [
    ['profile.firstName', 'ASC'],
    ['profile.lastName', 'ASC'],
  ],
  name_desc: [
    ['profile.firstName', 'DESC'],
    ['profile.lastName', 'DESC'],
  ],
  newest: [['profile.joinedAt', 'DESC']],
  oldest: [['profile.joinedAt', 'ASC']],
};

/** How many of a member's most recent vouchers are shown as avatars on the
 *  list card. */
const TOP_VOUCHERS_LIMIT = 4;

/** How many vouch-graph nodes (people who vouched for this member) are
 *  fetched for the detail view's trust graph. */
const GRAPH_NODE_LIMIT = 12;

/** How many recent given-vouch contributions are shown on the detail view. */
const CONTRIBUTION_LIMIT = 6;

// `Report.subjectId` for a `Member` subject is stored as either the member's
// slug or their raw userId (see the entity doc) — mirrors `UUID_RE` in both
// `AdminCommunitiesService` and `ModerationService.resolveReportedProfile`.
// A non-UUID string can never match a `uuid` column, so it is only ever tried
// against `slug`; a UUID-shaped one is tried against both, same as
// `resolveReportedProfile`.
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Scan cap for the flagged-members tab's two platform-wide reads (open
 *  member reports, suspended accounts). Sized like
 *  `AdminCommunitiesService`'s `MAX_SCANNED_REPORTS`: well above real scale,
 *  purely so neither query can ever be unbounded. */
const MAX_FLAGGED_SCAN = 2000;

/** The account tiers that put someone on the `/admin/staff` roster by tier
 *  alone. Plain members reach it only through a grant. */
const STAFF_ROSTER_TIERS = [UserRole.Moderator, UserRole.Admin];

/** Roster sort: admins first, then moderators, then grant holders on the
 *  member tier. */
const STAFF_ROSTER_TIER_RANK: Record<UserRole, number> = {
  [UserRole.Admin]: 0,
  [UserRole.Moderator]: 1,
  [UserRole.Member]: 2,
};

// Mirrors the (small, closed) set of `ModAuditLog.action` codes written by
// `ModerationService` — `MOD_ACTION_CODES` in `dto/mod-action.dto.ts`
// (`dismiss`, `warn`, `hide_content`, `remove_content`, `restrict`,
// `suspend`, `ban`, `shield`, `escalate`) plus the two appeal/lift-only codes
// seen in `moderation.service.ts` (`appeal_upheld`, `suspension_lifted`).
// Not imported from there: like `AdminCommunitiesService`'s duplicated
// `UUID_RE`, this is a private vocabulary detail of a different module, not a
// shared export — `warn`/`escalate`/any future/unknown code fall through to
// 'neutral' rather than erroring.
const GOOD_MODERATION_ACTIONS = new Set([
  'dismiss',
  'appeal_upheld',
  'suspension_lifted',
]);
const BAD_MODERATION_ACTIONS = new Set([
  'hide_content',
  'remove_content',
  'restrict',
  'suspend',
  'ban',
  'shield',
]);

type ModerationTimelineEntryInput = Parameters<
  typeof toAdminMemberDetail
>[0]['moderationTimeline'][number];
type ContributionInput = Parameters<
  typeof toAdminMemberDetail
>[0]['contributions'][number];

/**
 * Read model behind the admin dashboard's members tab: the paginated roster,
 * the flagged-members queue, and one member's full detail view.
 *
 * Every aggregate (vouch counts, top vouchers, open-report counts, community
 * names) is computed with one batched query per metric across the whole page
 * of members — never one query per member — mirroring
 * `AdminCommunitiesService`'s grouped-query pattern.
 */
@Injectable()
export class AdminMembersService {
  private readonly logger = new Logger(AdminMembersService.name);

  constructor(
    @InjectRepository(Profile) private readonly profiles: Repository<Profile>,
    @InjectRepository(User) private readonly users: Repository<User>,
    @InjectRepository(Vouch) private readonly vouches: Repository<Vouch>,
    @InjectRepository(CommunityMember)
    private readonly communityMembers: Repository<CommunityMember>,
    @InjectRepository(Report) private readonly reports: Repository<Report>,
    @InjectRepository(ModAuditLog)
    private readonly modAuditLogs: Repository<ModAuditLog>,
    @InjectRepository(UserStaffRole)
    private readonly staffRoles: Repository<UserStaffRole>,
    @InjectRepository(Invite) private readonly invites: Repository<Invite>,
    private readonly vouchService: VouchService,
    private readonly usersService: UsersService,
    private readonly dataSource: DataSource,
    private readonly ambassadors: AmbassadorsService,
    // PRD-372: moderators and admins answer the QueerPulse Team mailbox, so a
    // role change re-seats it (`OfficialMailboxSeatsService.resyncStaff`).
    private readonly officialMailboxSeats: OfficialMailboxSeatsService,
    // SEC-30: a revoked staff role drops the member's live sockets, so a
    // role-gated gateway (the magazine desk, VJ) re-checks them at once.
    private readonly eventEmitter: EventEmitter2,
  ) {}

  /**
   * One page of the roster. `viewerUserId` is the staff member reading it
   * (always passed by the controller). SEC-31: their own row carries a null
   * `openReportCount`, so the roster never tells them how many reports about
   * them are open, the same count `getMember` withholds on their own page.
   */
  async list(
    query: ListAdminMembersQuery,
    viewerUserId?: string,
  ): Promise<AdminMemberListDTO> {
    const page = query.page && query.page > 0 ? query.page : 1;

    const profileQueryBuilder = this.profiles
      .createQueryBuilder('profile')
      .innerJoin('profile.user', 'user', 'user.status = :active', {
        active: UserStatus.Active,
      });

    if (query.filter === 'verified') {
      profileQueryBuilder.andWhere('profile.verified = true');
    } else if (query.filter === 'new') {
      profileQueryBuilder.andWhere('profile.joinedAt >= :since', {
        since: new Date(Date.now() - NEW_MEMBER_WINDOW_MS),
      });
    }

    // Matched here rather than over the rows the client already holds, so a
    // member on a page nobody has loaded yet is still found. Names, handle and
    // pronouns are folded into one haystack, so "ana lopes" matches across the
    // first/last name columns and "Joao" finds "João".
    const searchTerm = query.q?.trim();
    if (searchTerm) {
      profileQueryBuilder.andWhere(
        `${ADMIN_MEMBERS_SEARCH_HAYSTACK} LIKE ${foldedSearchTerm('searchTerm')} ESCAPE '\\'`,
        { searchTerm: `%${escapeLikeTerm(searchTerm)}%` },
      );
    }

    const sortColumns = ADMIN_MEMBERS_SORT_COLUMNS[query.sort ?? 'name'];
    sortColumns.forEach(([column, direction], columnIndex) => {
      if (columnIndex === 0) {
        profileQueryBuilder.orderBy(column, direction);
      } else {
        profileQueryBuilder.addOrderBy(column, direction);
      }
    });
    profileQueryBuilder
      .addOrderBy('profile.userId', 'ASC')
      .skip((page - 1) * ADMIN_MEMBERS_PAGE_SIZE)
      .take(ADMIN_MEMBERS_PAGE_SIZE);

    const [profileRows, total] = await profileQueryBuilder.getManyAndCount();
    if (!profileRows.length) {
      return { items: [], total, page, pageSize: ADMIN_MEMBERS_PAGE_SIZE };
    }

    const userIds = profileRows.map((profileRow) => profileRow.userId);
    const slugs = profileRows.map((profileRow) => profileRow.slug);

    const [
      vouchCountsByUserId,
      topVouchersByVouchee,
      openReportCountByUserId,
      communityNamesByUserId,
      roleByUserId,
      staffRolesByUserId,
    ] = await Promise.all([
      this.vouchService.getVouchCounts(userIds),
      this.loadTopVouchers(userIds),
      this.loadOpenReportCounts(userIds, slugs),
      this.loadCommunityNames(userIds),
      this.loadRolesByUserId(userIds),
      this.loadStaffRolesByUserId(userIds),
    ]);

    const items = profileRows.map((profileRow) =>
      toAdminMemberCard({
        profile: {
          userId: profileRow.userId,
          slug: profileRow.slug,
          firstName: profileRow.firstName,
          lastName: profileRow.lastName,
          pronouns: profileRow.pronouns,
          tagline: profileRow.tagline,
          avatarUrl: toImageUrl(profileRow.avatarUrl),
          verified: profileRow.verified,
          joinedAt: profileRow.joinedAt,
        },
        role: roleByUserId.get(profileRow.userId) ?? UserRole.Member,
        openReportCount:
          profileRow.userId === viewerUserId
            ? null
            : (openReportCountByUserId.get(profileRow.userId) ?? 0),
        communities: communityNamesByUserId.get(profileRow.userId) ?? [],
        vouchCount: vouchCountsByUserId.get(profileRow.userId) ?? 0,
        vouchedBy: topVouchersByVouchee.get(profileRow.userId) ?? [],
        staffRoles: staffRolesByUserId.get(profileRow.userId) ?? [],
      }),
    );

    return { items, total, page, pageSize: ADMIN_MEMBERS_PAGE_SIZE };
  }

  /**
   * Everyone holding at least one additive staff-role grant, with the grants
   * they hold. Two batched queries (the grant table, then the profiles behind
   * it), never one per holder, matching the rest of this service.
   *
   * Admins are NOT listed here unless they were granted a role explicitly:
   * they are a superset at the guard, so a grant row is never written for
   * them. The `/admin/staff` page shows them from the platform roster instead.
   */
  async listStaffRoleHolders(): Promise<AdminStaffRoleHolderDTO[]> {
    const grantRows = await this.staffRoles.find({
      select: ['userId', 'role'],
    });
    if (!grantRows.length) return [];

    const grantsByUserId = new Map<string, string[]>();
    for (const grantRow of grantRows) {
      const existing = grantsByUserId.get(grantRow.userId);
      if (existing) existing.push(grantRow.role);
      else grantsByUserId.set(grantRow.userId, [grantRow.role]);
    }

    const profileRows = await this.profiles.find({
      where: { userId: In([...grantsByUserId.keys()]) },
      relations: { user: true },
    });
    return profileRows.map((profileRow) => ({
      id: profileRow.userId,
      slug: profileRow.slug,
      firstName: profileRow.firstName,
      lastName: profileRow.lastName,
      platformRole: profileRow.user.role,
      staffRoles: (grantsByUserId.get(profileRow.userId) ?? []).sort(),
    }));
  }

  /**
   * The whole `/admin/staff` roster as one row per person: the moderator and
   * admin account tiers, plus everyone holding any staff-role grant (badged or
   * unbadged), each carrying their avatar, account state and every grant.
   * Before this, the page merged `GET /platform/staff` with `staff-roles`
   * above and had no photo to show.
   *
   * WHO IS ON IT. All three statuses stay in: an admin deciding whether to
   * revoke a grant needs to see the suspended or deactivated person still
   * holding it, which is the one thing the public roster (active only, by
   * design) hides. House accounts (`isSystem`) are left out, since they are
   * platform machinery with nothing to manage here, and so is anyone without
   * a profile row, who has no slug or name to render.
   *
   * THE LIMIT. Applied per population, for the reason
   * `PlatformStaffService.loadRoster` gives: one shared `take` across the
   * union would let a long moderator bench push grant holders off the end.
   * The grant query is capped by grant ROWS, the tier query by people, and
   * the grant-holder lookup by people, all at `DEFAULT_LIST_LIMIT`, far above
   * any plausible staff.
   *
   * Three batched reads in total, whatever the roster size: grants and tiers
   * in parallel, then one lookup for the grant holders the tier read did not
   * already return.
   */
  async listStaffRoster(): Promise<AdminStaffRosterRowDTO[]> {
    const [grantRows, tierUsers] = await Promise.all([
      this.staffRoles.find({
        select: ['userId', 'role', 'grantedAt'],
        // Deterministic order so the cap, if it were ever reached, truncates
        // the same rows on every call.
        order: { userId: 'ASC', role: 'ASC' },
        take: DEFAULT_LIST_LIMIT,
      }),
      this.users.find({
        where: { role: In(STAFF_ROSTER_TIERS), isSystem: false },
        relations: { profile: true },
        order: { id: 'ASC' },
        take: DEFAULT_LIST_LIMIT,
      }),
    ]);

    const grantsByUserId = new Map<string, AdminStaffGrantDTO[]>();
    for (const grantRow of grantRows) {
      // `user_staff_roles.role` is a varchar validated at the app layer, so a
      // row written by an older build (or by hand) can hold a string this
      // build does not know. It is dropped, and a member whose only rows are
      // unknown strings holds nothing this build can show or revoke, so they
      // stay off the roster.
      if (!isStaffRoleId(grantRow.role)) continue;
      const heldGrants = grantsByUserId.get(grantRow.userId) ?? [];
      heldGrants.push({
        role: grantRow.role,
        grantedAt: grantRow.grantedAt.toISOString(),
      });
      grantsByUserId.set(grantRow.userId, heldGrants);
    }

    const rosterUsersById = new Map<string, User>();
    for (const tierUser of tierUsers) {
      rosterUsersById.set(tierUser.id, tierUser);
    }

    // An admin holding a grant is already loaded by the tier read, so only
    // the holders it missed (mostly the ordinary member tier) need a lookup.
    const missingHolderIds = [...grantsByUserId.keys()].filter(
      (holderId) => !rosterUsersById.has(holderId),
    );
    if (missingHolderIds.length) {
      const grantHolders = await this.users.find({
        where: { id: In(missingHolderIds), isSystem: false },
        relations: { profile: true },
        order: { id: 'ASC' },
        take: DEFAULT_LIST_LIMIT,
      });
      for (const grantHolder of grantHolders) {
        rosterUsersById.set(grantHolder.id, grantHolder);
      }
    }

    return [...rosterUsersById.values()]
      .filter((rosterUser) => rosterUser.profile?.slug)
      .map((rosterUser): AdminStaffRosterRowDTO => ({
        id: rosterUser.id,
        slug: rosterUser.profile.slug,
        firstName: rosterUser.profile.firstName,
        lastName: rosterUser.profile.lastName,
        avatarUrl: toVisibleAvatarUrl(rosterUser.profile),
        platformRole: rosterUser.role,
        status: rosterUser.status,
        joinedAt: rosterUser.createdAt.toISOString(),
        grants: sortGrantsByRegistryOrder(
          grantsByUserId.get(rosterUser.id) ?? [],
        ),
      }))
      .sort(
        (first, second) =>
          STAFF_ROSTER_TIER_RANK[first.platformRole] -
            STAFF_ROSTER_TIER_RANK[second.platformRole] ||
          first.firstName.localeCompare(second.firstName) ||
          first.lastName.localeCompare(second.lastName),
      );
  }

  /**
   * `viewerUserId` is the staff member reading the queue (always passed by
   * `AdminMembersController.listFlagged`). SEC-31: their own row is left out,
   * since it carries the reports about them (reason, latest detail, count);
   * every other staff member still sees it.
   */
  async listFlagged(viewerUserId?: string): Promise<FlaggedMemberDTO[]> {
    const [openMemberReports, suspendedUsers] = await Promise.all([
      // Both scans are bounded (BE-COM-36): neither carried a `take`, so the
      // flagged tab read every open member report and every suspended account
      // on the platform into memory on each load, and the report set then fans
      // out into a profile lookup. Newest-first, so the cap keeps the most
      // recent reports. `MAX_FLAGGED_SCAN` is far above the platform's current
      // scale; the flagged tab is a triage surface, not an exhaustive export.
      this.reports.find({
        where: {
          subjectType: ReportSubjectType.Member,
          status: In([ReportStatus.Open, ReportStatus.Escalated]),
        },
        order: { createdAt: 'DESC' },
        take: MAX_FLAGGED_SCAN,
      }),
      this.users.find({
        where: { status: UserStatus.Suspended },
        select: ['id'],
        take: MAX_FLAGGED_SCAN,
      }),
    ]);

    const suspendedUserIds = new Set(
      suspendedUsers.map((suspendedUser) => suspendedUser.id),
    );

    const reportsByOwnerUserId =
      await this.groupReportsByDiscoveredOwner(openMemberReports);

    const flaggedUserIds = [
      ...new Set([...reportsByOwnerUserId.keys(), ...suspendedUserIds]),
    ].filter((flaggedUserId) => flaggedUserId !== viewerUserId);
    if (!flaggedUserIds.length) return [];

    const profilesForFlaggedMembers = await this.profiles.find({
      where: { userId: In(flaggedUserIds) },
    });
    const resolvedUserIds = new Set(
      profilesForFlaggedMembers.map((profile) => profile.userId),
    );
    for (const flaggedUserId of flaggedUserIds) {
      if (!resolvedUserIds.has(flaggedUserId)) {
        this.logger.warn(
          `Member ${flaggedUserId} is flagged (open report or suspension) but has no profile row; omitting from the flagged list.`,
        );
      }
    }

    return profilesForFlaggedMembers.map((profile) => {
      const reportsForMember = reportsByOwnerUserId.get(profile.userId) ?? [];
      const openReportCount = reportsForMember.length;
      const suspended = suspendedUserIds.has(profile.userId);
      // Simple, documented heuristic — there is no dedicated "auto-frozen"
      // column anywhere in the schema. `moderationStateFor` only ever
      // distinguishes "frozen" from "limited" among suspended accounts, so
      // the split has to come from something else already on hand: whether
      // the suspension still has open reports driving it. Suspended with
      // open reports still outstanding reads as "limited" (an active,
      // in-progress case); suspended with none left open reads as "frozen"
      // (enforcement has run its course, nothing left under active review).
      const frozen = suspended && openReportCount === 0;
      return toFlaggedMember({
        profile: {
          userId: profile.userId,
          slug: profile.slug,
          firstName: profile.firstName,
          lastName: profile.lastName,
          avatarUrl: toImageUrl(profile.avatarUrl),
          joinedAt: profile.joinedAt,
        },
        openReportCount,
        moderation: { suspended, frozen },
        topReasonCode: this.topReasonCodeFor(reportsForMember),
        latestReportDetail: reportsForMember[0]?.detail ?? null,
      });
    });
  }

  /**
   * `viewerUserId` is the staff member opening the page (always passed by
   * `AdminMembersController.getMember`). SEC-31: when it is the member on the
   * page, the reports about them and the audit rows tied to those reports are
   * left out, so a reported staff member reads none of the case being built
   * about them; report-less rows (role and staff-role changes, citations)
   * stay. Every other staff member sees the page in full.
   */
  async getMember(
    idOrSlug: string,
    viewerUserId?: string,
  ): Promise<AdminMemberDetailDTO> {
    const where = UUID_RE.test(idOrSlug)
      ? [{ slug: idOrSlug }, { userId: idOrSlug }]
      : [{ slug: idOrSlug }];
    const profile = await this.profiles.findOne({ where });
    if (!profile) {
      throw new NotFoundException('Member not found');
    }

    const memberLookup = new MemberLookup(this.profiles);

    const [
      userRow,
      vouchCount,
      outboundVouchCount,
      vouchersReceived,
      memberReports,
      communityRows,
      vouchesGiven,
      staffRoleRows,
      pendingInviteCount,
    ] = await Promise.all([
      this.users.findOne({
        where: { id: profile.userId },
        // `email` is `select: false` on the entity, so it is named explicitly
        // here — the greppable opt-in the entity's own comment asks every
        // legitimate reader to use. It is read to be MASKED
        // (`toAdminMemberDetail` is the only place it is touched) and never
        // reaches the wire in full: that is the reveal endpoint's job, and the
        // reveal records who asked.
        select: {
          id: true,
          role: true,
          isSystem: true,
          email: true,
          hasInviteAccess: true,
        },
      }),
      this.vouchService.getVouchCount(profile.userId),
      this.vouches.count({
        where: { voucherId: profile.userId, withdrawnAt: IsNull() },
      }),
      this.vouches.find({
        where: { voucheeId: profile.userId, withdrawnAt: IsNull() },
        order: { createdAt: 'DESC' },
        take: GRAPH_NODE_LIMIT,
      }),
      this.reports.find({
        where: {
          subjectType: ReportSubjectType.Member,
          subjectId: In([profile.slug, profile.userId]),
        },
        order: { createdAt: 'DESC' },
      }),
      topLevelOnly(
        this.communityMembers
          .createQueryBuilder('member')
          .innerJoin(
            Community,
            'community',
            'community.id = member.community_id',
          )
          .select('member.role', 'role')
          .addSelect('community.name', 'name')
          .where('member.user_id = :userId', { userId: profile.userId }),
        'community',
      ).getRawMany<{ role: RosterRole; name: string }>(),
      this.vouches.find({
        where: { voucherId: profile.userId, withdrawnAt: IsNull() },
        order: { createdAt: 'DESC' },
        take: CONTRIBUTION_LIMIT,
      }),
      this.staffRoles.find({
        where: { userId: profile.userId },
        select: ['role'],
      }),
      // Still-usable links this member sent: the same `where` as
      // `InvitesService.myInvitesWhere('valid')` (pending, and a null expiry
      // never lapses).
      this.invites.count({
        where: {
          inviterId: profile.userId,
          status: InviteStatus.Pending,
          expiresAt: Or(IsNull(), MoreThan(new Date())),
        },
      }),
    ]);

    // SEC-31: see this method's doc comment.
    const isViewerTheMember =
      viewerUserId !== undefined && viewerUserId === profile.userId;
    const visibleMemberReports = isViewerTheMember ? [] : memberReports;

    const openReportCount = visibleMemberReports.filter(
      (report) =>
        report.status === ReportStatus.Open ||
        report.status === ReportStatus.Escalated,
    ).length;
    const reportIds = visibleMemberReports.map((report) => report.id);

    const [
      reportScopedAuditLogEntries,
      targetScopedAuditLogEntries,
      voucherRefsByUserId,
      voucheeRefsByUserId,
    ] = await Promise.all([
      reportIds.length
        ? this.modAuditLogs.find({
            where: { reportId: In(reportIds) },
            order: { createdAt: 'ASC' },
          })
        : Promise.resolve([] as ModAuditLog[]),
      // Report-LESS rows written directly against this member (e.g.
      // `evidence_cited` from the trust network graph inspector's Cite
      // action — ADM-9 — and `role_changed`/`staff_role_granted`/
      // `staff_role_revoked` from `updateRole`/`grantStaffRole`/
      // `revokeStaffRole`) never carry a `reportId`, so the query above never
      // finds them. Without this second lookup a citation the admin just
      // wrote would vanish from the very timeline the graph inspector
      // promises it lands in.
      // `SIGN_IN_EMAIL_VIEWED_ACTION` is excluded on purpose: it is a fact
      // about the admin who ran the lookup, and this timeline is read as the
      // case for and against the MEMBER. It stays in the governance audit feed,
      // which is the surface that answers "who looked at what".
      this.modAuditLogs.find({
        where: {
          targetUserId: profile.userId,
          action: Not(SIGN_IN_EMAIL_VIEWED_ACTION),
        },
        order: { createdAt: 'ASC' },
      }),
      memberLookup.byUserIds(
        vouchersReceived.map((vouch) => vouch.voucherId),
        { inactive: 'include' },
      ),
      memberLookup.byUserIds(
        vouchesGiven.map((vouch) => vouch.voucheeId),
        { inactive: 'include' },
      ),
    ]);
    // Both queries above can match the SAME row, so the id de-dupe below is
    // load-bearing. Since ENG-480 a sanction decided on a report also carries
    // the member in `targetUserId` (queue actions, ratified bans, direct
    // drawer restrictions), so a `member`-report sanction comes back from
    // both lookups, and a sanction on a content report (a post, a review)
    // reaches this timeline through the target lookup alone. Rows written
    // before ENG-480 carry no target and only surface through a `member`
    // report, as before.
    const auditLogEntriesById = new Map<string, ModAuditLog>();
    // SEC-31: a target-scoped row that came from a report (a sanction decided
    // on one) is part of that report's case, so it is left out for the member
    // themselves along with the report-scoped rows.
    // A citation (`evidence_cited`) is report-less and still evidence
    // gathered against them, so it is left out the same way.
    const visibleTargetScopedAuditLogEntries = isViewerTheMember
      ? targetScopedAuditLogEntries.filter(
          (auditLogEntry) =>
            auditLogEntry.reportId === null &&
            auditLogEntry.action !== EVIDENCE_CITED_ACTION,
        )
      : targetScopedAuditLogEntries;
    for (const auditLogEntry of [
      ...reportScopedAuditLogEntries,
      ...visibleTargetScopedAuditLogEntries,
    ]) {
      auditLogEntriesById.set(auditLogEntry.id, auditLogEntry);
    }
    const auditLogEntries = [...auditLogEntriesById.values()];

    const actorUserIds = [
      ...new Set(
        auditLogEntries
          .map((auditLogEntry) => auditLogEntry.actorId)
          .filter((actorId): actorId is string => actorId !== null),
      ),
    ];
    const actorRefsByUserId = await memberLookup.byUserIds(actorUserIds, {
      inactive: 'include',
    });

    const communities = communityRows.map((communityRow) => ({
      name: communityRow.name,
      role: this.toRosterRoleLabel(communityRow.role),
    }));

    const contributions: ContributionInput[] = vouchesGiven.map((vouch) => {
      const voucheeRef = voucheeRefsByUserId.get(vouch.voucheeId);
      return {
        kind: 'vouch',
        detail: voucheeRef
          ? `Vouched for ${voucheeRef.firstName} ${voucheeRef.lastName}`.trim()
          : 'Vouched for a member',
        at: vouch.createdAt,
      };
    });

    const moderationTimeline: ModerationTimelineEntryInput[] =
      auditLogEntries.map((auditLogEntry) => ({
        tone: this.toneForModAction(auditLogEntry.action),
        action: auditLogEntry.action,
        reasonCode: auditLogEntry.reasonCode,
        actorName: this.actorNameFor(auditLogEntry.actorId, actorRefsByUserId),
        note: auditLogEntry.note,
        at: auditLogEntry.createdAt,
        reportId: auditLogEntry.reportId,
      }));
    if (profile.verified) {
      moderationTimeline.push({
        tone: 'good',
        action: 'verified',
        reasonCode: null,
        actorName: null,
        note: null,
        at: profile.joinedAt,
        reportId: null,
      });
    }
    // SEC-31: on their own page the count is withheld, so "no reports"
    // would be a claim the page cannot make; the row is left off.
    if (openReportCount === 0 && !isViewerTheMember) {
      // Not a historical event (there is no "at" the platform recorded) —
      // stamped with the moment this detail view was built, purely so it can
      // slot into the same chronological timeline as everything else.
      moderationTimeline.push({
        tone: 'good',
        action: 'no_reports',
        reasonCode: null,
        actorName: null,
        note: null,
        at: new Date(),
        reportId: null,
      });
    }
    moderationTimeline.sort(
      (firstEntry, secondEntry) =>
        firstEntry.at.getTime() - secondEntry.at.getTime(),
    );

    // The trust graph carries BOTH directions: people who vouched for this
    // member (inbound) and people this member vouched for (outbound). Someone
    // on both sides collapses to a single `mutual` node. Deduped by slug.
    const graphNodeBySlug = new Map<string, VouchGraphNodeDTO>();
    const inboundOnlySlugs: string[] = [];
    const outboundOnlySlugs: string[] = [];

    for (const vouch of vouchersReceived) {
      const memberRef = voucherRefsByUserId.get(vouch.voucherId);
      if (!memberRef || graphNodeBySlug.has(memberRef.slug)) continue;
      graphNodeBySlug.set(memberRef.slug, {
        ...this.toVouchAvatar(
          memberRef.firstName,
          memberRef.lastName,
          memberRef.slug,
          memberRef.avatarUrl,
        ),
        direction: 'inbound',
      });
      inboundOnlySlugs.push(memberRef.slug);
    }

    for (const vouch of vouchesGiven) {
      const memberRef = voucheeRefsByUserId.get(vouch.voucheeId);
      if (!memberRef) continue;
      const existing = graphNodeBySlug.get(memberRef.slug);
      if (existing) {
        // Already inbound → they vouch for each other.
        existing.direction = 'mutual';
        continue;
      }
      graphNodeBySlug.set(memberRef.slug, {
        ...this.toVouchAvatar(
          memberRef.firstName,
          memberRef.lastName,
          memberRef.slug,
          memberRef.avatarUrl,
        ),
        direction: 'outbound',
      });
      outboundOnlySlugs.push(memberRef.slug);
    }

    // Order: mutual first (the strongest signal), then round-robin the two
    // one-way sets so a downstream node cap can never drop a whole direction.
    const nodeFor = (slug: string) => graphNodeBySlug.get(slug)!;
    const inboundOnly = inboundOnlySlugs
      .map(nodeFor)
      .filter((node) => node.direction === 'inbound');
    const outboundOnly = outboundOnlySlugs.map(nodeFor);
    const graphNodes: VouchGraphNodeDTO[] = [
      ...graphNodeBySlug.values(),
    ].filter((node) => node.direction === 'mutual');
    const maxOneWayLength = Math.max(inboundOnly.length, outboundOnly.length);
    for (let nodeIndex = 0; nodeIndex < maxOneWayLength; nodeIndex += 1) {
      const inboundNode = inboundOnly[nodeIndex];
      if (inboundNode) graphNodes.push(inboundNode);
      const outboundNode = outboundOnly[nodeIndex];
      if (outboundNode) graphNodes.push(outboundNode);
    }

    return toAdminMemberDetail({
      profile: {
        userId: profile.userId,
        slug: profile.slug,
        firstName: profile.firstName,
        lastName: profile.lastName,
        pronouns: profile.pronouns,
        avatarUrl: toImageUrl(profile.avatarUrl),
        verified: profile.verified,
        joinedAt: profile.joinedAt,
      },
      role: userRow?.role ?? UserRole.Member,
      isSystem: userRow?.isSystem ?? false,
      signInEmail: userRow?.email ?? null,
      openReportCount,
      vouchCount,
      outboundVouchCount,
      communities,
      contributions,
      moderationTimeline,
      graph: {
        center: this.toVouchAvatar(
          profile.firstName,
          profile.lastName,
          profile.slug,
          toImageUrl(profile.avatarUrl),
        ),
        nodes: graphNodes,
      },
      staffRoles: staffRoleRows.map((staffRoleRow) => staffRoleRow.role),
      hasInviteAccess: userRow?.hasInviteAccess ?? true,
      pendingInviteCount,
    });
  }

  /**
   * Grant or revoke `moderator` / `admin` on one member — the platform's only
   * way to make (or unmake) staff without editing the database by hand. The
   * body carries the target role in full, so this one method covers every
   * transition.
   *
   * Guardrails, all enforced here in the service (not the controller), and the
   * last-admin check + write done in one transaction so two admins demoting the
   * last two admins concurrently can't both pass their count read:
   *  - an admin can never change their OWN role (no accidental self-lockout,
   *    and no self-promotion games) — `actorUserId` vs. the target;
   *  - a `isSystem` house account's role is immutable (it is deliberately a
   *    plain `member` that never rides `RolesGuard`);
   *  - the LAST admin can never be demoted, or the platform loses every admin
   *    surface with no way back in.
   *
   * The change is recorded in the shared `mod_audit_logs` trail with a NULL
   * `reportId` (it is not report-driven), mirroring how a lifted suspension is
   * logged. Such rows intentionally don't surface in the report-filtered audit
   * feed or a member's report timeline.
   */
  async updateRole(
    actorUserId: string,
    idOrSlug: string,
    targetRole: UserRole,
  ): Promise<AdminMemberRoleDTO> {
    const profile = await this.resolveMemberProfile(idOrSlug);
    const targetUserId = profile.userId;

    if (targetUserId === actorUserId) {
      throw new ForbiddenException(
        'You can’t change your own role — ask another admin to do it.',
      );
    }

    let hasRoleChanged = false;
    let isDemotionFromStaffTier = false;
    const appliedRole = await this.dataSource.transaction(async (manager) => {
      const users = manager.getRepository(User);
      const targetUser = await users.findOne({
        where: { id: targetUserId },
        select: ['id', 'role', 'isSystem', 'restricted', 'restrictedUntil'],
      });
      if (!targetUser) {
        throw new NotFoundException('Member not found');
      }

      if (targetUser.isSystem) {
        throw new ForbiddenException(
          'The house account’s role can’t be changed.',
        );
      }

      const previousRole = targetUser.role;
      hasRoleChanged = previousRole !== targetRole;
      isDemotionFromStaffTier =
        (previousRole === UserRole.Admin && targetRole !== UserRole.Admin) ||
        (previousRole === UserRole.Moderator && targetRole === UserRole.Member);
      if (previousRole === targetRole) {
        // Nothing changed — return without writing an audit row for a no-op.
        return previousRole;
      }

      // SEC-146: a member under an active restriction can't be moved up a
      // tier. Lifting the restriction stays its own audited act, so staff
      // lift it first and then promote.
      const isPromotion =
        STAFF_ROSTER_TIER_RANK[targetRole] <
        STAFF_ROSTER_TIER_RANK[previousRole];
      if (isPromotion && isRestrictionInForce(targetUser)) {
        throw promotionTargetRestricted();
      }

      // Demoting an admin: never let the final admin lose the role, or the
      // platform is locked out of every admin surface. SEC-35: what has to
      // remain is another ACTIVE admin, since an admin in deletion grace,
      // deactivated or suspended reaches no admin surface. Counted inside the
      // transaction under a lock on every active admin row, so two demotions
      // at the same moment queue and the second sees the first.
      if (previousRole === UserRole.Admin && targetRole !== UserRole.Admin) {
        const otherActiveAdmins =
          await this.usersService.countOtherActiveAdmins(manager, targetUserId);
        if (otherActiveAdmins === 0) {
          throw new ConflictException(
            'This is the last admin — promote another member to admin before removing this one.',
          );
        }
      }

      await users.update({ id: targetUserId }, { role: targetRole });

      const auditLogs = manager.getRepository(ModAuditLog);
      await auditLogs.save(
        auditLogs.create({
          reportId: null,
          actorId: actorUserId,
          targetUserId,
          targetName: `${profile.firstName} ${profile.lastName}`.trim(),
          action: 'role_changed',
          reasonCode: null,
          note: `${previousRole} → ${targetRole}`,
          duration: null,
        }),
      );

      // Leads: leaving the Admin tier ends Leads access unless the member
      // holds the music_manager_producer grant (the hook re-checks), and
      // every lead assignment goes with it in this transaction.
      if (previousRole === UserRole.Admin && targetRole !== UserRole.Admin) {
        await dropLeadAssignmentsOfUser(manager, targetUserId);
      }

      // Cultural Production: leaving the staff tier ends access unless the
      // member holds one of its two grants (the hook re-checks), and every
      // task assignment goes with it in this transaction.
      if (previousRole !== UserRole.Member && targetRole === UserRole.Member) {
        await dropCulturalTaskAssignmentsOfUser(manager, targetUserId);
      }

      // A moderator or admin can't sit as a co-host on a house Music event,
      // so a move up into either tier ends every such seat the member holds.
      const isPromotionIntoStaffTier =
        STAFF_ROSTER_TIERS.includes(targetRole) &&
        STAFF_ROSTER_TIER_RANK[targetRole] <
          STAFF_ROSTER_TIER_RANK[previousRole];
      if (isPromotionIntoStaffTier) {
        await lockCohostSeatsForMember(manager, targetUserId);
        await this.endHouseMusicCohostSeats(
          manager,
          actorUserId,
          targetUserId,
          `${profile.firstName} ${profile.lastName}`.trim(),
          HOUSE_MUSIC_SEAT_END_DETAILS.staffTier,
        );
      }

      return targetRole;
    });

    // SEC-30: after the commit, a member moved down out of Admin or Moderator
    // loses every live socket a gateway admitted by that role (the magazine
    // desk admits an Admin, VJ and the lockdown rule read the role too). No
    // `sessionId`, so every session stays signed in and each socket's
    // reconnect handshake re-reads the new role. Emitted before the best
    // effort steps below, so a failure there cannot skip it.
    if (isDemotionFromStaffTier) {
      const revokedEvent: UserSessionRevokedEvent = { userId: targetUserId };
      this.eventEmitter.emit(USER_SESSION_REVOKED, revokedEvent);
    }

    // ENG-457: the admin tier opens the ambassadors admin routes, so an admin
    // may hold a staff seat in the ambassadors circle. Any non-admin outcome
    // releases a seat the member no longer qualifies for. A no-op for anyone
    // with no seat or who still holds the `partnerships` grant.
    if (appliedRole !== UserRole.Admin) {
      await this.ambassadors.releaseStaffSeat(targetUserId);
    }
    // PRD-372: the QueerPulse Team mailbox's staff are its moderators and
    // admins, so a change into or out of either role re-seats it now rather
    // than at the next hourly sweep. Best effort: the role change has already
    // committed, and the sweep repairs whatever this misses.
    if (hasRoleChanged) {
      try {
        await this.officialMailboxSeats.resyncStaff();
      } catch (error) {
        this.logger.error(
          `QueerPulse Team mailbox resync after a role change failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }

    return toAdminMemberRole({
      userId: targetUserId,
      slug: profile.slug,
      role: appliedRole,
      isSystem: false,
    });
  }

  /**
   * Resolves the member behind an admin-facing `:id` route param, which may
   * be either the profile slug or the raw userId — the lookup `updateRole`
   * has always done, now shared with `grantStaffRole`/`revokeStaffRole` too.
   */
  private async resolveMemberProfile(idOrSlug: string): Promise<Profile> {
    const where = UUID_RE.test(idOrSlug)
      ? [{ slug: idOrSlug }, { userId: idOrSlug }]
      : [{ slug: idOrSlug }];
    const profile = await this.profiles.findOne({ where });
    if (!profile) {
      throw new NotFoundException('Member not found');
    }
    return profile;
  }

  /**
   * Ends every co-host seat the member holds on a house Music event, inside
   * the caller's transaction, and writes one `music_event_cohost_removed`
   * row per ended seat (actor: the acting admin, target: the member). The
   * caller takes `lockCohostSeatsForMember` first, so a concurrent co-host
   * add for this member can't land a seat after the removal.
   */
  private async endHouseMusicCohostSeats(
    manager: EntityManager,
    actorUserId: string,
    memberUserId: string,
    memberName: string,
    detail: HouseMusicSeatEndDetail,
  ): Promise<void> {
    const removedSeats = await removeHouseMusicCohostSeats(
      manager,
      memberUserId,
    );
    const auditLogs = manager.getRepository(ModAuditLog);
    for (const removedSeat of removedSeats) {
      await writeMusicEventAudit(auditLogs, {
        actorId: actorUserId,
        action: MUSIC_EVENT_AUDIT_ACTIONS.cohostRemoved,
        eventSlug: removedSeat.eventSlug,
        eventTitle: removedSeat.eventTitle,
        targetUserId: memberUserId,
        targetName: memberName,
        detail,
      });
    }
  }

  /**
   * Grant one additive "staff role" (`STAFF_ROLES`) to a member — orthogonal
   * to `updateRole`'s account tier, so unlike it there is deliberately NEITHER
   * a self-grant block (an admin already holds every capability, so granting
   * themselves a staff role is harmless) NOR a last-holder guardrail (zero
   * holders of a given staff role is a valid state).
   *
   * Idempotent: granting a role the member already holds writes no duplicate
   * `user_staff_roles` row and no second audit entry. Mirrors `updateRole`'s
   * house-account guardrail — the `isSystem` account can't hold staff roles
   * either. The change is recorded in `mod_audit_logs` with a NULL `reportId`
   * and `<role id>: <reason>` as the `note` (`staffRoleAuditNote`), the same
   * shape `updateRole` uses for `role_changed`. Rows written before PRD-288
   * carry the bare role id and still read correctly.
   *
   * Also idempotent under a race: two concurrent grants of the same
   * `(userId, role)` can both pass the `alreadyHeld` check and race on the
   * INSERT, and the loser hits the `@Unique(['userId', 'role'])` constraint on
   * `user_staff_roles`. Postgres poisons the whole transaction on that
   * failure (no further statements can run on it without a ROLLBACK), so the
   * loser's in-transaction recompute never happens — but the winner already
   * committed the row (and the one audit entry), so the desired end state is
   * already true. The `catch` below detects exactly that unique-violation
   * (mirrors `VouchService.vouch` / `JoinRequestsService`'s use of
   * `isUniqueViolation`) and recomputes `staffRoles` on a fresh query
   * instead of surfacing a 500.
   */
  async grantStaffRole(
    actorUserId: string,
    idOrSlug: string,
    role: StaffRoleId,
    // PRD-288. Required on the HTTP surface (`GrantStaffRoleDto.reason`) and
    // optional HERE, for one caller: `AdminWriterApplicationsService.review`
    // grants `magazine_writer` when an editor approves a writer application,
    // and that grant's "why" already lives in the application row it came out
    // of. Every path a human drives sends one. Recorded in `mod_audit_logs`
    // alongside the role id (`staffRoleAuditNote`).
    reason?: string,
  ): Promise<{ userId: string; slug: string; staffRoles: string[] }> {
    const profile = await this.resolveMemberProfile(idOrSlug);
    const targetUserId = profile.userId;

    let staffRoleList: string[];
    try {
      staffRoleList = await this.dataSource.transaction(async (manager) => {
        const users = manager.getRepository(User);
        const targetUser = await users.findOne({
          where: { id: targetUserId },
          select: ['id', 'isSystem', 'restricted', 'restrictedUntil'],
        });
        if (!targetUser) {
          throw new NotFoundException('Member not found');
        }
        if (targetUser.isSystem) {
          throw new ForbiddenException(
            'The house account can’t hold staff roles.',
          );
        }

        // A holder of the music_manager_producer grant runs house Music
        // events as staff, so they can't also sit as a co-host on one. The
        // seat lock is taken before the grant is read, so a co-host add for
        // this member waits for this grant to commit and then sees it.
        const isMusicManagerProducerGrant =
          role === MUSIC_MANAGER_PRODUCER_ROLE;
        if (isMusicManagerProducerGrant) {
          await lockCohostSeatsForMember(manager, targetUserId);
        }

        const grants = manager.getRepository(UserStaffRole);
        const alreadyHeld = await grants.findOne({
          where: { userId: targetUserId, role },
        });
        if (!alreadyHeld) {
          // SEC-146: a staff grant to a member under an active restriction is
          // refused; an idempotent re-grant above stays a no-op.
          if (isRestrictionInForce(targetUser)) {
            throw promotionTargetRestricted();
          }
          await grants.save(
            grants.create({
              userId: targetUserId,
              role,
              grantedById: actorUserId,
            }),
          );

          const auditLogs = manager.getRepository(ModAuditLog);
          await auditLogs.save(
            auditLogs.create({
              reportId: null,
              actorId: actorUserId,
              targetUserId,
              targetName: `${profile.firstName} ${profile.lastName}`.trim(),
              action: 'staff_role_granted',
              reasonCode: null,
              note: staffRoleAuditNote(role, reason),
              duration: null,
            }),
          );

          if (isMusicManagerProducerGrant) {
            await this.endHouseMusicCohostSeats(
              manager,
              actorUserId,
              targetUserId,
              `${profile.firstName} ${profile.lastName}`.trim(),
              HOUSE_MUSIC_SEAT_END_DETAILS.grant,
            );
          }
        }

        const holdings = await grants.find({
          where: { userId: targetUserId },
          select: ['role'],
        });
        return holdings.map((holding) => holding.role);
      });
    } catch (error) {
      if (!isUniqueViolation(error)) {
        throw error;
      }
      // Race loser: the winner's grant (and audit row) already committed, so
      // this is not a real conflict — don't write a second audit row, just
      // report the now-current holdings from a fresh query (the aborted
      // transaction above can't run any more statements).
      const holdings = await this.staffRoles.find({
        where: { userId: targetUserId },
        select: ['role'],
      });
      staffRoleList = holdings.map((holding) => holding.role);
    }

    return {
      userId: targetUserId,
      slug: profile.slug,
      staffRoles: staffRoleList,
    };
  }

  /**
   * Revoke one additive staff role. A no-op — no delete, no audit row — when
   * the member doesn't hold it, mirroring `updateRole`'s no-op-on-same-role
   * path. Same house-account guardrail as `grantStaffRole`, and the same
   * `<role id>: <reason>` audit note.
   */
  async revokeStaffRole(
    actorUserId: string,
    idOrSlug: string,
    role: StaffRoleId,
    // PRD-288, same contract as `grantStaffRole` above. Required on the HTTP
    // surface (`RevokeStaffRoleDto.reason`); optional here only because the
    // parameter shape is shared with the grant. There is no internal caller of
    // this one today.
    reason?: string,
  ): Promise<{ userId: string; slug: string; staffRoles: string[] }> {
    const profile = await this.resolveMemberProfile(idOrSlug);
    const targetUserId = profile.userId;

    let hasRevokedGrant = false;
    const staffRoleList = await this.dataSource.transaction(async (manager) => {
      const users = manager.getRepository(User);
      const targetUser = await users.findOne({
        where: { id: targetUserId },
        select: ['id', 'role', 'isSystem'],
        // Waits out a concurrent demotion, so the Leads cleanup reads the committed role.
        lock: { mode: 'pessimistic_read' },
      });
      if (!targetUser) {
        throw new NotFoundException('Member not found');
      }
      if (targetUser.isSystem) {
        throw new ForbiddenException(
          'The house account can’t hold staff roles.',
        );
      }

      const grants = manager.getRepository(UserStaffRole);
      const deleteResult = await grants.delete({
        userId: targetUserId,
        role,
      });
      if (deleteResult.affected) {
        hasRevokedGrant = true;
        const auditLogs = manager.getRepository(ModAuditLog);
        await auditLogs.save(
          auditLogs.create({
            reportId: null,
            actorId: actorUserId,
            targetUserId,
            targetName: `${profile.firstName} ${profile.lastName}`.trim(),
            action: 'staff_role_revoked',
            reasonCode: null,
            note: staffRoleAuditNote(role, reason),
            duration: null,
          }),
        );
      }

      // Leads: losing the music_manager_producer grant ends Leads access
      // below the Admin tier, and every lead assignment goes with it in this
      // transaction. Runs on a no-op revoke too; the hook re-checks access.
      if (
        role === 'music_manager_producer' &&
        targetUser.role !== UserRole.Admin
      ) {
        await dropLeadAssignmentsOfUser(manager, targetUserId);
      }

      // Cultural Production: losing cultural_producer or music_manager_producer
      // below the staff tier ends access unless the other grant remains (the
      // hook re-checks), and every task assignment goes with it.
      if (
        (role === 'cultural_producer' || role === 'music_manager_producer') &&
        targetUser.role === UserRole.Member
      ) {
        await dropCulturalTaskAssignmentsOfUser(manager, targetUserId);
      }

      const holdings = await grants.find({
        where: { userId: targetUserId },
        select: ['role'],
      });
      return holdings.map((holding) => holding.role);
    });

    // SEC-30: after the commit, a revoked grant that admits a live socket
    // (`SOCKET_GATING_STAFF_ROLES`: the magazine desk, VJ) drops every live
    // socket of the member, and each reconnect handshake re-reads the
    // grants. No `sessionId`, so no socket is told it was signed out and the
    // member's sessions stay signed in. Emitted before the seat release
    // below, so a failure there cannot skip it. A no-op revoke emits nothing.
    if (hasRevokedGrant && SOCKET_GATING_STAFF_ROLES.includes(role)) {
      const revokedEvent: UserSessionRevokedEvent = { userId: targetUserId };
      this.eventEmitter.emit(USER_SESSION_REVOKED, revokedEvent);
    }

    // ENG-457: the `partnerships` grant earns a staff seat in the ambassadors
    // circle, so losing it gives the seat up (an admin keeps it). Runs after
    // the revoke commits and lets a failure surface: the grant is already
    // gone, and a retry of this revoke, a no-op on the grant, runs the
    // release again. So it runs even when this call deleted nothing.
    if (role === CIRCLE_STAFF_ROLE) {
      await this.ambassadors.releaseStaffSeat(targetUserId);
    }

    return {
      userId: targetUserId,
      slug: profile.slug,
      staffRoles: staffRoleList,
    };
  }

  /**
   * Set or clear one member's monthly invite quota override
   * (`User.inviteMonthlyQuota`). `quota === null` clears it, falling back to
   * the platform-wide `INVITE_MONTHLY_QUOTA` default the next time
   * `InvitesService.resolveMonthlyLimit` reads it. Unlike `updateRole` /
   * `grantStaffRole`, this is a resource-limits lever rather than a
   * moderation action, so there is deliberately no self-change or
   * house-account guardrail — the class-level Admin-only guard is the only
   * gate.
   *
   * It IS audited (BE-COM-34). On an invite-only platform, how many people a
   * member may bring in is a consequential lever, and every neighbouring
   * admin action on this service (`updateRole`, `grantStaffRole`,
   * `revokeStaffRole`) already writes a `mod_audit_logs` row; this one wrote
   * nothing, so a raised quota left no trace of who raised it. The row
   * carries the old and new value in `note` and is written in the same
   * transaction as the update, so the trail can never disagree with the
   * column.
   *
   * A no-op (the quota already holds the requested value) writes no row,
   * matching `updateRole`.
   */
  async updateInviteQuota(
    idOrSlug: string,
    quota: number | null,
    actorUserId: string,
  ): Promise<{
    userId: string;
    slug: string;
    inviteMonthlyQuota: number | null;
  }> {
    const profile = await this.resolveMemberProfile(idOrSlug);
    const targetUserId = profile.userId;

    await this.dataSource.transaction(async (manager) => {
      const users = manager.getRepository(User);
      const targetUser = await users.findOne({
        where: { id: targetUserId },
        select: ['id', 'inviteMonthlyQuota'],
      });
      if (!targetUser) {
        throw new NotFoundException('Member not found');
      }
      const previousQuota = targetUser.inviteMonthlyQuota;
      if (previousQuota === quota) return;

      await users.update({ id: targetUserId }, { inviteMonthlyQuota: quota });

      const auditLogs = manager.getRepository(ModAuditLog);
      await auditLogs.save(
        auditLogs.create({
          reportId: null,
          actorId: actorUserId,
          targetUserId,
          targetName: `${profile.firstName} ${profile.lastName}`.trim(),
          action: 'invite_quota_changed',
          reasonCode: null,
          // `null` renders as "default" rather than an empty string so the
          // audit feed reads as "default → 12" / "12 → default", matching what
          // clearing the override actually means (fall back to the
          // platform-wide `INVITE_MONTHLY_QUOTA`).
          note: `${previousQuota ?? 'default'} → ${quota ?? 'default'}`,
          duration: null,
        }),
      );
    });

    return {
      userId: targetUserId,
      slug: profile.slug,
      inviteMonthlyQuota: quota,
    };
  }

  /**
   * Pause or turn back on one member's ability to send invites
   * (`User.hasInviteAccess`). While it is false, `InvitesService` refuses
   * create and resend with `INVITE_ACCESS_DISABLED`; the rest of the account
   * is untouched. Same resource lever as `updateInviteQuota`, so the same
   * shape: no self-change or house-account guardrail, the class-level
   * Admin-only guard is the only gate.
   *
   * Audited (`INVITE_ACCESS_CHANGED_ACTION`) in the same transaction as the
   * update, so the trail can never disagree with the column. A no-op writes
   * no row and still returns the current state.
   */
  async updateInviteAccess(
    idOrSlug: string,
    hasInviteAccess: boolean,
    actorUserId: string,
  ): Promise<AdminMemberInviteAccessDTO> {
    const profile = await this.resolveMemberProfile(idOrSlug);
    const targetUserId = profile.userId;

    await this.dataSource.transaction(async (manager) => {
      const users = manager.getRepository(User);
      const targetUser = await users.findOne({
        where: { id: targetUserId },
        select: ['id', 'hasInviteAccess'],
      });
      if (!targetUser) {
        throw new NotFoundException('Member not found');
      }
      if (targetUser.hasInviteAccess === hasInviteAccess) return;

      await users.update({ id: targetUserId }, { hasInviteAccess });

      const auditLogs = manager.getRepository(ModAuditLog);
      await auditLogs.save(
        auditLogs.create({
          reportId: null,
          actorId: actorUserId,
          targetUserId,
          targetName: `${profile.firstName} ${profile.lastName}`.trim(),
          action: INVITE_ACCESS_CHANGED_ACTION,
          reasonCode: null,
          note: hasInviteAccess ? 'Invites turned back on' : 'Invites paused',
          duration: null,
        }),
      );
    });

    return {
      userId: targetUserId,
      slug: profile.slug,
      hasInviteAccess,
    };
  }

  /**
   * `listFlagged` doesn't know its member set up front — it has to discover
   * it from the reports themselves. Every `Report.subjectId` for a `Member`
   * subject is always tried as a slug; a UUID-shaped one is also tried as a
   * raw userId (mirrors `ModerationService.resolveReportedProfile`, batched
   * across every report in ONE profile lookup instead of one per report).
   */
  private async groupReportsByDiscoveredOwner(
    memberSubjectReports: Report[],
  ): Promise<Map<string, Report[]>> {
    const reportsByOwnerUserId = new Map<string, Report[]>();
    if (!memberSubjectReports.length) return reportsByOwnerUserId;

    const distinctSubjectIds = [
      ...new Set(memberSubjectReports.map((report) => report.subjectId)),
    ];
    const uuidShapedSubjectIds = distinctSubjectIds.filter((subjectId) =>
      UUID_RE.test(subjectId),
    );

    const profileWhereConditions = uuidShapedSubjectIds.length
      ? [{ slug: In(distinctSubjectIds) }, { userId: In(uuidShapedSubjectIds) }]
      : [{ slug: In(distinctSubjectIds) }];
    const matchingProfiles = await this.profiles.find({
      where: profileWhereConditions,
    });

    const ownerUserIdBySubjectId = new Map<string, string>();
    for (const matchingProfile of matchingProfiles) {
      if (distinctSubjectIds.includes(matchingProfile.slug)) {
        ownerUserIdBySubjectId.set(
          matchingProfile.slug,
          matchingProfile.userId,
        );
      }
      if (uuidShapedSubjectIds.includes(matchingProfile.userId)) {
        ownerUserIdBySubjectId.set(
          matchingProfile.userId,
          matchingProfile.userId,
        );
      }
    }

    for (const report of memberSubjectReports) {
      const ownerUserId = ownerUserIdBySubjectId.get(report.subjectId);
      if (!ownerUserId) continue; // subjectId resolves to no live profile
      const existingReports = reportsByOwnerUserId.get(ownerUserId);
      if (existingReports) {
        existingReports.push(report);
      } else {
        reportsByOwnerUserId.set(ownerUserId, [report]);
      }
    }
    return reportsByOwnerUserId;
  }

  /** The most frequent `reasonCode` among a member's open reports; ties break
   *  toward the most recent occurrence, since `reportsForMember` is already
   *  newest-first. */
  private topReasonCodeFor(reportsForMember: Report[]): string | null {
    if (!reportsForMember.length) return null;
    const countByReasonCode = new Map<string, number>();
    for (const report of reportsForMember) {
      countByReasonCode.set(
        report.reasonCode,
        (countByReasonCode.get(report.reasonCode) ?? 0) + 1,
      );
    }
    let topReasonCode: string | null = null;
    let topCount = 0;
    for (const report of reportsForMember) {
      const count = countByReasonCode.get(report.reasonCode) ?? 0;
      if (count > topCount) {
        topCount = count;
        topReasonCode = report.reasonCode;
      }
    }
    return topReasonCode;
  }

  /** Top `TOP_VOUCHERS_LIMIT` most recent vouchers per vouchee, across every
   *  given `voucheeIds`, in one query. */
  private async loadTopVouchers(
    voucheeIds: string[],
  ): Promise<Map<string, VouchAvatarDTO[]>> {
    const topVouchersByVouchee = new Map<string, VouchAvatarDTO[]>();
    if (!voucheeIds.length) return topVouchersByVouchee;

    // Bounded fetch. The naive "load ALL vouch rows for these voucheeIds, then
    // cap per-group in JS" pulls thousands of rows for a heavily-vouched member
    // only to discard all but TOP_VOUCHERS_LIMIT of them. A ROW_NUMBER() window
    // ranks each vouchee's vouchers newest-first IN SQL and the outer WHERE
    // keeps only the top N per group, so the DB returns at most
    // voucheeIds.length * TOP_VOUCHERS_LIMIT rows regardless of vouch volume —
    // same per-group "most recent N" semantics as the previous JS cap.
    // (`this.vouches.manager.createQueryBuilder()` — a builder with NO initial
    // FROM — so the subquery is the sole FROM, not a comma-join against
    // `vouches`.)
    const rankedRows = await this.vouches.manager
      .createQueryBuilder()
      .select('ranked.voucher_id', 'voucherId')
      .addSelect('ranked.vouchee_id', 'voucheeId')
      .from(
        (subQuery) =>
          subQuery
            .select('inner_vouch.voucher_id', 'voucher_id')
            .addSelect('inner_vouch.vouchee_id', 'vouchee_id')
            .addSelect(
              'ROW_NUMBER() OVER (PARTITION BY inner_vouch.vouchee_id ORDER BY inner_vouch.created_at DESC, inner_vouch.id DESC)',
              'rn',
            )
            .from(Vouch, 'inner_vouch')
            .where('inner_vouch.vouchee_id IN (:...voucheeIds)', { voucheeIds })
            .andWhere('inner_vouch.withdrawn_at IS NULL'),
        'ranked',
      )
      .where('ranked.rn <= :topVouchersLimit', {
        topVouchersLimit: TOP_VOUCHERS_LIMIT,
      })
      .orderBy('ranked.vouchee_id')
      .addOrderBy('ranked.rn')
      .getRawMany<{ voucherId: string; voucheeId: string }>();

    // Rows arrive already capped at TOP_VOUCHERS_LIMIT per vouchee and ordered
    // newest-first within each group (rn ascending), so grouping is a plain
    // append with no re-sort or re-cap needed.
    const vouchRowsByVouchee = new Map<
      string,
      { voucherId: string; voucheeId: string }[]
    >();
    for (const rankedRow of rankedRows) {
      const existingRows = vouchRowsByVouchee.get(rankedRow.voucheeId);
      if (existingRows) {
        existingRows.push(rankedRow);
      } else {
        vouchRowsByVouchee.set(rankedRow.voucheeId, [rankedRow]);
      }
    }

    const voucherIds = [
      ...new Set(
        [...vouchRowsByVouchee.values()]
          .flat()
          .map((vouchRow) => vouchRow.voucherId),
      ),
    ];
    const memberLookup = new MemberLookup(this.profiles);
    const voucherRefsByUserId = await memberLookup.byUserIds(voucherIds, {
      inactive: 'include',
    });

    for (const [voucheeId, vouchRowsForVouchee] of vouchRowsByVouchee) {
      const vouchAvatars: VouchAvatarDTO[] = [];
      for (const vouchRow of vouchRowsForVouchee) {
        const voucherRef = voucherRefsByUserId.get(vouchRow.voucherId);
        if (voucherRef) {
          vouchAvatars.push(
            this.toVouchAvatar(
              voucherRef.firstName,
              voucherRef.lastName,
              voucherRef.slug,
              voucherRef.avatarUrl,
            ),
          );
        }
      }
      topVouchersByVouchee.set(voucheeId, vouchAvatars);
    }
    return topVouchersByVouchee;
  }

  /** Open/escalated report counts for a page of members in one grouped
   *  query. `userIds` and `slugs` are parallel arrays (same member, same
   *  index) since a report's `subjectId` may use either form. */
  private async loadOpenReportCounts(
    userIds: string[],
    slugs: string[],
  ): Promise<Map<string, number>> {
    const openReportCountByUserId = new Map<string, number>();
    const subjectIds = [...userIds, ...slugs];
    if (!subjectIds.length) return openReportCountByUserId;

    const countRows = await this.reports
      .createQueryBuilder('report')
      .select('report.subject_id', 'subjectId')
      .addSelect('COUNT(*)', 'count')
      .where('report.subject_type = :subjectType', {
        subjectType: ReportSubjectType.Member,
      })
      .andWhere('report.status IN (:...statuses)', {
        statuses: [ReportStatus.Open, ReportStatus.Escalated],
      })
      .andWhere('report.subject_id IN (:...subjectIds)', { subjectIds })
      .groupBy('report.subject_id')
      .getRawMany<{ subjectId: string; count: string }>();

    const countBySubjectId = new Map(
      countRows.map((countRow) => [countRow.subjectId, Number(countRow.count)]),
    );
    for (let rowIndex = 0; rowIndex < userIds.length; rowIndex += 1) {
      const userId = userIds[rowIndex];
      const slug = slugs[rowIndex];
      if (userId === undefined || slug === undefined) continue;
      openReportCountByUserId.set(
        userId,
        (countBySubjectId.get(userId) ?? 0) + (countBySubjectId.get(slug) ?? 0),
      );
    }
    return openReportCountByUserId;
  }

  /** Every top-level community name each of `userIds` belongs to, in one
   *  query. A space is excluded: this list names top-level communities, and
   *  a space counts as part of its parent. */
  private async loadCommunityNames(
    userIds: string[],
  ): Promise<Map<string, string[]>> {
    const communityNamesByUserId = new Map<string, string[]>();
    if (!userIds.length) return communityNamesByUserId;

    const rows = await topLevelOnly(
      this.communityMembers
        .createQueryBuilder('member')
        .innerJoin(Community, 'community', 'community.id = member.community_id')
        .select('member.user_id', 'userId')
        .addSelect('community.name', 'name')
        .where('member.user_id IN (:...userIds)', { userIds }),
      'community',
    ).getRawMany<{ userId: string; name: string }>();

    for (const row of rows) {
      const existingNames = communityNamesByUserId.get(row.userId);
      if (existingNames) {
        existingNames.push(row.name);
      } else {
        communityNamesByUserId.set(row.userId, [row.name]);
      }
    }
    return communityNamesByUserId;
  }

  /** Platform role for a page of members, in one query, so the roster can show
   *  each member's role without an N+1 or joining `user` onto every card. */
  private async loadRolesByUserId(
    userIds: string[],
  ): Promise<Map<string, UserRole>> {
    const roleByUserId = new Map<string, UserRole>();
    if (!userIds.length) return roleByUserId;
    const userRows = await this.users.find({
      where: { id: In(userIds) },
      select: ['id', 'role'],
    });
    for (const userRow of userRows) {
      roleByUserId.set(userRow.id, userRow.role);
    }
    return roleByUserId;
  }

  /** Staff-role grants for a page of members, in one batched query (never one
   *  per member) — mirrors `loadRolesByUserId`. */
  private async loadStaffRolesByUserId(
    userIds: string[],
  ): Promise<Map<string, string[]>> {
    const staffRolesByUserId = new Map<string, string[]>();
    if (!userIds.length) return staffRolesByUserId;
    const grantRows = await this.staffRoles.find({
      where: { userId: In(userIds) },
      select: ['userId', 'role'],
    });
    for (const grantRow of grantRows) {
      const existing = staffRolesByUserId.get(grantRow.userId);
      if (existing) {
        existing.push(grantRow.role);
      } else {
        staffRolesByUserId.set(grantRow.userId, [grantRow.role]);
      }
    }
    return staffRolesByUserId;
  }

  private toRosterRoleLabel(role: RosterRole): 'owner' | 'mod' | 'member' {
    if (role === RosterRole.Owner) return 'owner';
    if (role === RosterRole.Mod) return 'mod';
    return 'member';
  }

  /** `null` actorId means the acting moderator erased their account (see
   *  `ModAuditLog.actorId`'s doc) — mirrors `AuditEntryDTO`'s 'Deleted
   *  member' fallback in `moderation-response.ts`. A non-null actorId with no
   *  resolvable profile is a defensive fallback that should not occur. */
  private actorNameFor(
    actorId: string | null,
    actorRefsByUserId: Map<string, MemberRef>,
  ): string | null {
    if (!actorId) return 'Deleted member';
    const actorRef = actorRefsByUserId.get(actorId);
    if (!actorRef) return 'Unknown moderator';
    return `${actorRef.firstName} ${actorRef.lastName}`.trim();
  }

  private toneForModAction(action: string): 'good' | 'neutral' | 'bad' {
    if (GOOD_MODERATION_ACTIONS.has(action)) return 'good';
    if (BAD_MODERATION_ACTIONS.has(action)) return 'bad';
    return 'neutral';
  }

  private toVouchAvatar(
    firstName: string,
    lastName: string,
    slug: string,
    avatarUrl: string | null,
  ): VouchAvatarDTO {
    return {
      initials: initialsFor(firstName, lastName),
      tone: toneFor(slug),
      slug,
      avatarUrl,
    };
  }
}

/**
 * Registry order (`STAFF_ROLES`), so a person holding several grants reads the
 * same way on every load and the row does not reorder itself between two
 * calls that read the grant rows in a different sequence.
 */
function sortGrantsByRegistryOrder(
  grants: AdminStaffGrantDTO[],
): AdminStaffGrantDTO[] {
  return [...grants].sort(
    (first, second) =>
      STAFF_ROLE_IDS.indexOf(first.role) - STAFF_ROLE_IDS.indexOf(second.role),
  );
}
