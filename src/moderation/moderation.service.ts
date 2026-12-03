import {
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  DataSource,
  EntityManager,
  FindOptionsWhere,
  In,
  IsNull,
  LessThan,
  Not,
  Repository,
  SelectQueryBuilder,
} from 'typeorm';
import { SUPPORT_OPEN_REPORT_THRESHOLD } from '../admin-communities/admin-communities-response';
import { AuthService } from '../auth/auth.service';
import { isUniqueViolation } from '../common/db-errors';
import { CursorKeyset, cursorPaginate } from '../common/cursor-pagination';
import { CommunityMembershipService } from '../communities/community-membership.service';
import { ContentModerationService } from '../content-moderation/content-moderation.service';
import { IdentitiesService } from '../identities/identities.service';
import { loadSentAsIdentities, SENT_AS_PERSON_ROLE } from './sent-as-identity';
import { NotificationType } from '../notifications/entities/notification.entity';
import { NotificationsService } from '../notifications/notifications.service';
import {
  Report,
  ReportSeverity,
  ReportStatus,
  ReportSubjectType,
} from '../reports/entities/report.entity';
import { Listing } from '../listings/entities/listing.entity';
import { Conversation } from '../messaging/entities/conversation.entity';
import {
  ConversationParticipant,
  ConversationRole,
} from '../messaging/entities/conversation-participant.entity';
import { Message } from '../messaging/entities/message.entity';
import { Profile } from '../users/entities/profile.entity';
import { Subprofile } from '../subprofiles/entities/subprofile.entity';
import { User, UserRole, UserStatus } from '../users/entities/user.entity';
import { AdminQueueNotificationsService } from '../admin-queue-notifications/admin-queue-notifications.service';
import { AdminQueueKey } from '../admin-queue-notifications/admin-queue.registry';
import { AccountEnforcementService } from './account-enforcement.service';
import { LiftSuspensionDto } from './dto/lift-suspension.dto';
import {
  ListModReportsQuery,
  ModReportsSort,
  ModReportsTab,
} from './dto/list-mod-reports.query';
import { AuditFeedQuery } from './dto/audit-feed.query';
import { CreateAppealDto } from './dto/create-appeal.dto';
import { ModActionCode, ModActionDto } from './dto/mod-action.dto';
import { ModBulkActionDto } from './dto/mod-bulk-action.dto';
import { ReasonCode } from '../reports/reason-catalogue';
import { formatReportReference } from '../reports/report-reference';
import { ReviewAppealDto } from './dto/review-appeal.dto';
import { Appeal, AppealStatus } from './entities/appeal.entity';
import { ModAuditLog } from './entities/mod-audit-log.entity';
import { AuditFeedViewer, ModAuditService } from './mod-audit.service';
import { statusForAction } from './mod-action-status';
import {
  appealAlreadyDecided,
  appealWindowClosed,
  contentActionUnsupported,
  enforcementTargetUnresolved,
} from './enforcement-refusals';
import {
  COMMUNITY_BAN_AUDIT_ACTION,
  COMMUNITY_REMOVAL_AUDIT_ACTION,
} from '../communities/community-governance-log.service';
// The `member_removed` label the removal's community lookup filters on. A bare
// string enum from an entity file, so it adds no provider and no edge to the
// module graph, the same way the audit-action constants above do not.
import { GovernanceLogAction } from '../communities/entities/community-governance-log.entity';
import { BAN_PENDING_AUDIT_ACTION } from './ban-ratification-window';
import { BanRatificationService } from './ban-ratification.service';
import { BanRatificationStatus } from './entities/ban-ratification.entity';
import { RatifyBanDto } from './dto/ratify-ban.dto';
import {
  APPEAL_FILING_WINDOW_DAYS,
  appealDecisionDueAt,
  appealFilingWindowClosesAt,
  isWithinAppealFilingWindow,
} from './appeal-window';
import { ListAppealsQuery, ModAppealsTab } from './dto/list-appeals.query';
import {
  ReportSubjectResolution,
  ReportSubjectResolverService,
} from './report-subject-resolver.service';
import {
  isSubjectBySnapshotOrAuthor,
  reportAboutActorRefusal,
} from './report-about-actor';
import { MESSAGE_SNAPSHOT_TYPE } from '../reports/report-evidence';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  ACCOUNT_REINSTATED,
  ACCOUNT_REMOVED,
  AccountReinstatedEvent,
  AccountRemovedEvent,
} from '../ban-evasion/ban-evasion.events';
import { RemovalKind } from '../ban-evasion/entities/removed-account-signal.entity';
import {
  AppealAppellant,
  AppealDTO,
  AppealOriginal,
  AuditEntryDTO,
  BanRatificationDTO,
  AuditFeedResponseDTO,
  MemberAppealDTO,
  ModAppealsResponse,
  ModCounts,
  ModReportDetail,
  ModReportClusterDTO,
  ModReportDTO,
  ModReportedDTO,
  ModReporterDTO,
  ModReportsResponse,
  ResolutionNotifiedParty,
  SubmittedAppealDTO,
  toAppealDTO,
  toMemberAppealDTO,
  toModReportDTO,
  toResolutionDTO,
  toSubmittedAppealDTO,
} from './moderation-response';

const DEFAULT_LIMIT = 20;

/**
 * TS-06 surge thresholds: how big a pile on ONE `(subjectType, subjectId)`
 * pair has to be before the queue calls it a surge.
 *
 * These are the auto-freeze thresholds, deliberately. `CommunityAutoFreezeService`
 * already decides "this is a pile-up, not thirty independent complaints" with
 * exactly this pair of numbers one layer down (`isReportPileUp`: at least
 * SUPPORT_OPEN_REPORT_THRESHOLD open reports AND at least three DIFFERENT
 * people behind them), and a queue that drew the line somewhere else would
 * disagree with the freeze a moderator is looking at.
 *
 * `MIN_PILEUP_REPORTERS` is module-private over there, so the value is
 * restated here rather than imported. The distinct-reporter floor is the half
 * that matters: without it, one determined member filing under five different
 * reason codes reads as a surge.
 */
const SURGE_MIN_OPEN_REPORTS = SUPPORT_OPEN_REPORT_THRESHOLD;
const SURGE_MIN_DISTINCT_REPORTERS = 3;

/**
 * How many report ids one cluster carries back. Matches `ModBulkActionDto`'s
 * `@ArrayMaxSize(100)`, so "action the whole pile" is always a single
 * `PATCH /mod/reports/bulk` the server will accept.
 */
const CLUSTER_ID_CAP = 100;

/** One raw row of the TS-06 cluster aggregate (see `clustersFor`). Every
 *  count is cast to `int` in SQL so it arrives as a number rather than the
 *  string node-postgres returns for a `bigint`. */
interface ClusterAggregateRow {
  subjectType: ReportSubjectType;
  subjectId: string;
  openCount: number;
  distinctReporterCount: number;
  overdueCount: number;
  severityRank: number;
  firstReportedAt: string | Date;
  lastReportedAt: string | Date;
  reportIds: string[] | null;
}

/** Severity, ranked most severe first, for the `MIN(...)` in the cluster
 *  aggregate. Postgres enum ordering follows label creation order, which is
 *  not something a query should quietly depend on. */
const SEVERITY_RANK: ReportSeverity[] = [
  ReportSeverity.Emergency,
  ReportSeverity.High,
  ReportSeverity.Medium,
  ReportSeverity.Low,
];

// The moderator actions a member can actually appeal — the ones that land on
// an account or its content. `dismiss`/`escalate` and the appeal bookkeeping
// actions (`appeal_upheld`, `suspension_lifted`, `restriction_lifted`, …) are
// not contestable outcomes, so they never become the target of a fresh appeal.
const APPEALABLE_ACTIONS = [
  'warn',
  'hide_content',
  'remove_content',
  'restrict',
  'suspend',
  'ban',
  // TS-12. A ban held for a second moderator's signature has already suspended
  // the member (see `BAN_INTERIM_SUSPENSION`), so it is a real consequence they
  // are living under and must be contestable while it stands. An overturned
  // appeal against it also withdraws the hold, so the second moderator cannot
  // ratify a ban the appeal has already reversed
  // (`revertOriginalAction`).
  BAN_PENDING_AUDIT_ACTION,
  // TS-11, step 5, and the reason this list is not just platform actions any
  // more. A community ban writes `community_ban_applied` with no report and the
  // barred member in `target_user_id` (wave 2,
  // `community-governance-log.service.ts`). Until it was appealable here, the
  // member was told to "contact its moderators", which the product offers no
  // way to do.
  COMMUNITY_BAN_AUDIT_ACTION,
  // PRD-28. The other half of the same act. A removal that lets the member
  // come back is still a moderator's decision about them, and it now leaves a
  // `community_member_removed` row (`CommunitiesService.removeMember`) so it
  // can be contested. Listed separately from the bar so an appeal against a
  // removal is labelled, and reasoned about, as the removal it is.
  COMMUNITY_REMOVAL_AUDIT_ACTION,
];

// The appealable actions that lock a member out of their account. A suspended
// member files through the bare appeal route (`AccountSuspendedPage`,
// `AccountBannedPage`) with no `actionId`, so the fallback in
// `resolveAppealTarget` limits itself to these for them: the appeal lands on
// the lockout they are living under, and a content sanction written after it
// (a removed post, say) cannot claim the one appeal each action allows.
const ACCOUNT_LOCKOUT_ACTIONS = ['suspend', 'ban', BAN_PENDING_AUDIT_ACTION];

// Loose enough to guard `Repository.findOne({ where: { userId: subjectId } })`
// from a Postgres "invalid input syntax for type uuid" error when a
// non-member subjectId (a slug, a content id, ...) is checked against a
// `uuid` column.
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * One report a bulk action could not apply. `reason` is the refusal's
 * sentence as before; `code` is its machine-readable reason when the refusal
 * carried one (SEC-31's `REPORT_ABOUT_ACTOR`, the enforcement-target codes),
 * so the queue can name it in the moderator's language. Additive: a client
 * reading `reason` alone is unaffected.
 */
export interface BulkActionFailure {
  id: string;
  reason: string;
  code?: string;
}

/**
 * Members-only images (2026-12-02): the report's evidence as the drawer
 * receives it. A `message-snapshot` attachment keeps its facts and drops its
 * `storageKey`, which names the uploader's user id, for a `hasStoredFile`
 * flag: the drawer opens the file through
 * `GET /mod/report-message-attachment/:reportId`, which reads the key from
 * the stored report itself. The stored row is never changed.
 */
export function evidenceForReportDrawer(evidence: unknown[]): unknown[] {
  return evidence.map((entry) => {
    if (
      typeof entry !== 'object' ||
      entry === null ||
      Reflect.get(entry, 'type') !== MESSAGE_SNAPSHOT_TYPE
    ) {
      return entry;
    }
    const attachment: unknown = Reflect.get(entry, 'attachment');
    if (typeof attachment !== 'object' || attachment === null) {
      return entry;
    }
    const { storageKey, ...attachmentFacts } = attachment as Record<
      string,
      unknown
    >;
    return {
      ...entry,
      attachment: {
        ...attachmentFacts,
        hasStoredFile: typeof storageKey === 'string' && storageKey.length > 0,
      },
    };
  });
}

/** The `code` on a coded `HttpException` body, or null. */
function refusalCodeOf(error: unknown): string | null {
  if (!(error instanceof HttpException)) return null;
  const body = error.getResponse();
  if (typeof body !== 'object' || body === null) return null;
  const code: unknown = Reflect.get(body, 'code');
  return typeof code === 'string' && code.length > 0 ? code : null;
}

/**
 * Facade over the moderation queue/detail/appeals read+action paths. The two
 * cohesive clusters it once owned inline now live in dedicated services —
 * audit-log write/read + actor-name resolution in {@link ModAuditService}, and
 * account enforcement (suspend/ban/lift/restore + deactivation-sync) in
 * {@link AccountEnforcementService}. Every public method below keeps its
 * original signature and behavior; the extraction is a concern split, not an
 * API change.
 */
@Injectable()
export class ModerationService {
  constructor(
    @InjectRepository(Report) private readonly reports: Repository<Report>,
    @InjectRepository(Appeal) private readonly appeals: Repository<Appeal>,
    @InjectRepository(ModAuditLog)
    private readonly auditLogs: Repository<ModAuditLog>,
    @InjectRepository(Profile) private readonly profiles: Repository<Profile>,
    // Read-only: `resolveAppealTarget` reads the appellant's account status
    // to steer a suspended member's bare appeal onto their lockout. Provided
    // through `UsersModule`'s re-exported `TypeOrmModule`.
    @InjectRepository(User) private readonly users: Repository<User>,
    // Read-only: a `listing`-subject report's detail view surfaces the live
    // listing's pasted evidence (item #13). Registered directly on
    // `ModerationModule` (TypeORM allows the same entity in multiple modules —
    // see the module's `AccountDeactivation` precedent).
    @InjectRepository(Listing) private readonly listings: Repository<Listing>,
    private readonly dataSource: DataSource,
    private readonly auth: AuthService,
    private readonly audit: ModAuditService,
    private readonly accountEnforcement: AccountEnforcementService,
    private readonly contentModeration: ContentModerationService,
    private readonly notifications: NotificationsService,
    // Backs the community-owner/mod carve-out in `actOnReport` — see
    // `assertCanActOnReport` — and, since TS-14, the community-id -> slug
    // lookup the queue rows carry (`refsByIds`/`slugById`). Read-only,
    // entity-registration-only module (`CommunityMembershipModule`), not the
    // full `CommunitiesModule`.
    private readonly communityMembership: CommunityMembershipService,
    // Resolves a report's subject to its author, its excerpt and its owning
    // community, for every subject type. Read-only, holds only the
    // `DataSource`, so it adds no edge to the module graph.
    private readonly subjectResolver: ReportSubjectResolverService,
    // Emits `ACCOUNT_REMOVED` after a permanent ban commits, so the ban-evasion
    // module can keep correlation material for the invite review queue.
    private readonly eventEmitter: EventEmitter2,
    // TS-12. The queue's link to the second-moderator hold a `ban` now opens:
    // this facade exposes the pending queue and the ratify/decline decision on
    // `/mod/ratifications`, and withdraws a hold when an appeal overturns the
    // ban it was for.
    private readonly banRatification: BanRatificationService,
    private readonly adminQueueNotifications: AdminQueueNotificationsService,
    // Task 21 review M3: the queue's business display name for an `identity`
    // report, in place of the mailbox identity's raw uuid. Read-only.
    // `IdentitiesModule` imports only `TypeOrmModule.forFeature`, so
    // importing it closes no cycle.
    private readonly identities: IdentitiesService,
  ) {}

  // The two actions whose whole point is to change the target content's
  // visibility. `hide_content` withholds it from public/member reads;
  // `remove_content` tombstones it. Recorded in the `content_moderation` state
  // table, in the same transaction as the report status + audit row.
  /** The "reported" name for a message whose sender erased their account. */
  private static readonly FORMER_MEMBER_HANDLE = 'Former member';

  private static readonly CONTENT_ACTIONS = new Set<string>([
    'hide_content',
    'remove_content',
  ]);

  /**
   * ENG-484. The subject types a `hide_content` / `remove_content` can land on:
   * exactly the ones with a read path that honours `content_moderation`.
   *
   * AN ALLOWLIST ON PURPOSE. A takedown on a subject nobody reads writes a row,
   * resolves the report and tells the moderator it worked while the content
   * stays up. Listing what IS wired means a subject type added to the taxonomy
   * later refuses takedowns until someone gives it a reader and adds it here.
   *
   * Left out, each for a reason: `conversation` is moderated one `message` at
   * a time, `identity` through the `listing` / `business` / `company` behind
   * it, and a `venue` report describes a place in prose with nothing to hide.
   * A takedown on any of them answers {@link contentActionUnsupported}.
   */
  private static readonly CONTENT_TAKEDOWN_SUBJECT_TYPES: ReadonlySet<ReportSubjectType> =
    new Set<ReportSubjectType>([
      ReportSubjectType.Member,
      ReportSubjectType.Post,
      ReportSubjectType.Reply,
      ReportSubjectType.Message,
      ReportSubjectType.Community,
      ReportSubjectType.Housing,
      ReportSubjectType.Flatmate,
      ReportSubjectType.Landlord,
      ReportSubjectType.LandlordRecommendation,
      ReportSubjectType.Listing,
      ReportSubjectType.Business,
      ReportSubjectType.Review,
      ReportSubjectType.Company,
      ReportSubjectType.Job,
      ReportSubjectType.Event,
      ReportSubjectType.EventPhoto,
      ReportSubjectType.Subprofile,
      ReportSubjectType.MagazineComment,
      ReportSubjectType.Volunteering,
      // PRD-443: `HousingGroupsService.listVisibleListings` and its enquiry
      // path both skip a group room with a hidden or removed row.
      ReportSubjectType.GroupListing,
      // A community gift has no hidden state: `removeCommunityGiftOnTakedown`
      // (called from `ContentModerationService.applyAction`) removes it for
      // either takedown action.
      ReportSubjectType.CommunityGift,
    ]);

  // The actions that produce a member-facing outcome the sanctioned member
  // should be told about. `warn` has no account effect (so `enforceAgainstUser`
  // returns null for it) but is still an outcome the member must hear — the
  // audit named "warned" first, and since TS-02 it reaches the author of
  // reported content, not only the subject of a `member` report. `restrict` was added once `enforceAgainstUser`
  // started giving it a real, time-boxed effect (previously a no-op, so there
  // was nothing to report) — it reuses the exact suspend/ban notification path
  // via `resolveOutcomeTarget`'s `enforceResult` fallback below.
  private static readonly OUTCOME_ACTIONS = new Set<string>([
    'warn',
    'restrict',
    'suspend',
    'ban',
  ]);

  /**
   * What a community owner/mod may do to a report on their own community's
   * post or reply, without holding a platform Moderator/Admin role. See
   * `assertCanActOnReport` for every condition attached to it.
   *
   * `remove_content` is here since TS-08. The community console used to take a
   * post down through the community delete endpoint and then close the report
   * with `dismiss`, so the audit log, the resolution block and the admin badge
   * all read "Dismissed" for the single most common community action, and no
   * `content_moderation` row was ever written. Anyone auditing that community
   * read "dismissed" over and over and concluded its moderators did nothing.
   * Sending the real action instead means the takedown and the report close
   * commit together in one transaction, exactly as the platform path already
   * does, and the appeal machinery finally has a true record to rest on.
   *
   * `escalate` is here since TS-07, so an emergency report a community mod may
   * not settle has somewhere to go. TS-14 leans on it much harder: on an
   * `event_photo` report it is the ONLY one of the three that survives, since
   * a community moderator cannot be shown the photograph.
   *
   * Everything else (warn/suspend/ban/restrict/hide_content) stays platform
   * staff only: those are account-level or platform-wide consequences.
   */
  private static readonly COMMUNITY_MOD_ACTIONS = new Set<ModActionCode>([
    'dismiss',
    'remove_content',
    'escalate',
  ]);

  // GET /mod/reports — filterable, cursor-paginated queue. `tab` (not
  // `status`, which the frontend never sends — C4) is mapped to a status
  // filter server-side. The envelope is now the shared `CursorPage`
  // (`{ data, pageInfo: { nextCursor, hasMore } }`) every other list endpoint
  // uses, with the queue's real per-tab `counts` carried alongside it — the
  // former one-off `{ items, counts, page: { cursor } }` outlier is gone.
  async list(
    query: ListModReportsQuery,
    actorId?: string,
  ): Promise<ModReportsResponse> {
    const qb = this.reports.createQueryBuilder('r');
    this.applyTabFilter(qb, query.tab);

    if (query.subjectType) {
      qb.andWhere('r.subjectType = :subjectType', {
        subjectType: query.subjectType,
      });
    }
    if (query.subjectId) {
      qb.andWhere('r.subjectId = :subjectId', { subjectId: query.subjectId });
    }
    if (query.severity) {
      qb.andWhere('r.severity = :severity', { severity: query.severity });
    }
    if (query.community) {
      this.applyCommunityFilter(qb, query.community);
    }
    if (query.filter === 'emergencies') {
      qb.andWhere('r.severity = :emergencySeverity', {
        emergencySeverity: ReportSeverity.Emergency,
      });
    }
    // `filter: 'mine'` (COM-5): the caller's own claimed reports, via the
    // `assigned_moderator_id` column (`AddReportAssignee`) + the self-assign/
    // unassign `PATCH /mod/reports/:id/assignment` route. `actorId` is always
    // present when this filter can fire — `ModerationController.listReports`
    // passes the authenticated moderator's id — but guard anyway so a
    // hypothetical unauthenticated caller sees an empty result, never
    // everyone else's assigned reports.
    if (query.filter === 'mine') {
      qb.andWhere('r.assignedModeratorId = :actorId', {
        actorId: actorId ?? null,
      });
    }
    // TS-06's two triage filters. `overdue` is the SLA window that has already
    // closed on a report nobody has decided yet; `surge` is the pile-on shape
    // the flat queue could not show.
    if (query.filter === 'overdue') {
      qb.andWhere('r.slaDueAt < now()').andWhere(
        'r.status != :resolvedForOverdue',
        { resolvedForOverdue: ReportStatus.Resolved },
      );
    }
    if (query.filter === 'surge') {
      this.applySurgeFilter(qb);
    }
    // `sort` is now actually honoured (BE-COM-11): it was validated by the
    // DTO and then never read, so every listing came back newest-first
    // whatever the queue asked for — and newest-first is the one ordering the
    // "emergency within 1h" SLA can't be worked from. `undefined` keeps the
    // default `(created_at, id) DESC` page.
    const { rows, nextCursor, hasMore } = await cursorPaginate(
      qb,
      query.cursor,
      query.limit ?? DEFAULT_LIMIT,
      'r',
      // `reports.created_at` is `timestamptz(3)` since
      // `NarrowReportCursorPrecision1793520300000`, so the default path can
      // order on the raw column instead of a non-indexable `date_trunc`.
      true,
      ModerationService.keysetForSort(query.sort),
    );

    // SEC-31: a staff member never sees a report about themselves or their
    // own content in the queue, so neither the reporter's name nor the
    // controls to close it reach the person reported. Dropped AFTER paging so
    // the cursor (taken from the last fetched row) still advances past them;
    // a page can come back shorter than `limit` with `hasMore` still true.
    // Every other staff member sees these rows unchanged.
    await this.releaseAssignmentsHeldBySubject(rows);
    const visibleRows = actorId
      ? await this.withoutReportsAboutActor(rows, actorId)
      : rows;

    const [items, counts, clusters] = await Promise.all([
      this.toRows(visibleRows),
      this.computeCounts(),
      this.clustersFor(visibleRows),
    ]);

    return { data: items, pageInfo: { nextCursor, hasMore }, counts, clusters };
  }

  /**
   * The alternate cursor keyset for a requested `sort`, or `undefined` for the
   * default newest-first page.
   *
   * `priority` pages on `sla_due_at` ASC — soonest-due first. That column is
   * derived from `severity` at creation (`report-severity.ts`: emergency is
   * +1h, low is days out), so ordering by it IS "most severe, then oldest"
   * without a `CASE severity WHEN ...` expression no index could serve.
   * `age` pages on `created_at` ASC — oldest first.
   *
   * Both columns are `timestamptz(3)` and both have a matching `(column, id)`
   * ASC index (see `NarrowReportCursorPrecision1793520300000`); the precision
   * is what makes the raw-column keyset safe against duplicate rows at a page
   * boundary.
   */
  private static keysetForSort(
    sort: ModReportsSort | undefined,
  ): CursorKeyset<Report> | undefined {
    if (sort === 'priority') {
      return {
        columnExpr: '"r"."sla_due_at"',
        direction: 'ASC',
        kind: 'date',
        getValue: (row) => row.slaDueAt,
      };
    }
    if (sort === 'age') {
      return {
        columnExpr: '"r"."created_at"',
        direction: 'ASC',
        kind: 'date',
        getValue: (row) => row.createdAt,
      };
    }
    return undefined;
  }

  // GET /mod/reports/:id — includes the `detail{...}` block the drawer
  // renders (I6). `actorId` is always passed by `ModerationController`; it is
  // optional only like `list`'s, for callers with no staff member behind them.
  // SEC-31: a report about the caller is refused with a reason code.
  async getById(id: string, actorId?: string): Promise<ModReportDTO> {
    const report = await this.findReportOrThrow(id);
    await this.releaseAssignmentsHeldBySubject([report]);
    if (actorId) await this.assertReportNotAboutActor(report, actorId);
    return this.toRow(report, true);
  }

  /**
   * SEC-31: a report claimed by the very staff member it turns out to be
   * about (claimed before the rule existed, or before a later filing or a
   * team change made them its subject) is released the next time it is read,
   * so it sits in nobody's "Assigned to me" and a colleague can claim it.
   * Batched per assignee; the UPDATE is guarded on the assignee still being
   * that person, and the rows in hand are updated to match.
   */
  private async releaseAssignmentsHeldBySubject(
    reports: Report[],
  ): Promise<void> {
    const reportsByAssignee = new Map<string, Report[]>();
    for (const report of reports) {
      if (!report.assignedModeratorId) continue;
      const held = reportsByAssignee.get(report.assignedModeratorId) ?? [];
      held.push(report);
      reportsByAssignee.set(report.assignedModeratorId, held);
    }
    for (const [assigneeId, heldReports] of reportsByAssignee) {
      const aboutAssignee = await this.reportIdsAboutActor(
        heldReports,
        assigneeId,
      );
      if (!aboutAssignee.size) continue;
      await this.reports
        .createQueryBuilder()
        .update(Report)
        .set({ assignedModeratorId: null, assignedAt: null })
        .where('id IN (:...releasedIds)', { releasedIds: [...aboutAssignee] })
        .andWhere('assigned_moderator_id = :assigneeId', { assigneeId })
        .execute();
      for (const report of heldReports) {
        if (!aboutAssignee.has(report.id)) continue;
        report.assignedModeratorId = null;
        report.assignedAt = null;
      }
    }
  }

  // PATCH /mod/reports/:id — one moderator action against one report. Maps
  // `action` → `status` server-side (C6); writes one audit log row. Returns
  // `ModReportDTO` without `detail` (only present on the GET-by-id drawer
  // fetch, per `moderation.api.ts`'s doc comment).
  //
  // The controller only requires an active member for this one route (its
  // class-level `@Roles(Moderator, Admin)` is overridden here) — see
  // `assertCanActOnReport` for the actual authorization: platform
  // Moderator/Admin (unchanged), OR a community owner/mod dismissing,
  // removing or escalating a report scoped to a post, a reply or a gathering
  // photo in the community they moderate.
  async actOnReport(
    id: string,
    actorId: string,
    actorRole: string,
    dto: ModActionDto,
  ): Promise<ModReportDTO> {
    const report = await this.findReportOrThrow(id);
    const hasFullReportVisibility = await this.assertCanActOnReport(
      report,
      actorId,
      actorRole,
      dto.action,
    );
    ModerationService.assertContentActionSupported(report, dto.action);
    // The report's own state machine (BE-COM-03): `open -> resolved |
    // escalated`, `escalated -> resolved`, and `resolved` is TERMINAL. Nothing
    // used to read `report.status` here at all, so a resolved report could be
    // acted on again — re-running `enforceAgainstUser` (a second suspension,
    // another `revokeAllForUser`), overwriting the resolution block with a new
    // actor/action, appending another audit row and re-notifying the reporter.
    const expectedStatus = ModerationService.assertActionableStatus(report);

    // Report status, enforcement against the member, and the audit row commit
    // together or not at all. A resolved report whose suspension failed to
    // write is exactly the bug this method exists to fix, in a subtler form.
    const { saved, enforceResult, auditLogId } =
      await this.dataSource.transaction(async (manager) => {
        // Claim the transition with a conditional UPDATE before doing anything
        // consequential — the same race-safe pattern
        // `CommunitiesService.triageJoinRequest` uses. Two moderators acting on
        // the same report concurrently both reach here; the second blocks on
        // this row lock, then sees the committed status and loses with
        // `affected === 0`, so enforcement runs exactly once.
        const claimed = await manager.update(
          Report,
          { id: report.id, status: expectedStatus },
          { status: statusForAction(dto.action) },
        );
        if (claimed.affected !== 1) {
          throw new ConflictException(
            'This report has already been actioned by someone else.',
          );
        }

        const enforceResult = await this.accountEnforcement.enforceAgainstUser(
          manager,
          report,
          dto,
          actorId,
        );

        // TS-12. A `ban` that is waiting on a second moderator has not banned
        // anyone, and the immutable trail must say so. The audit row reads
        // `ban_pending_ratification` and carries the hold's expiry as its
        // duration; the canonical `ban` row is written later, by the moderator
        // who actually ratifies it.
        const auditAction =
          enforceResult?.kind === 'ban_pending'
            ? BAN_PENDING_AUDIT_ACTION
            : dto.action;
        const auditDuration =
          enforceResult?.kind === 'ban_pending'
            ? (enforceResult.suspendedUntil?.toISOString() ?? undefined)
            : dto.duration;

        report.status = statusForAction(dto.action);
        if (report.status === ReportStatus.Resolved) {
          await this.applyResolution(
            report,
            actorId,
            dto,
            enforceResult,
            auditAction,
            auditDuration,
          );
        }
        const saved = await manager.save(report);

        // ENG-480: the row names the member the decision landed on, so the
        // author of hidden content can appeal it and the admin member drawer
        // lists it. The id comes back out for the appeal deep link.
        const auditTargetUserId = await this.auditTargetUserIdFor(
          report,
          dto,
          enforceResult,
        );
        const auditLogId = await this.audit.writeAuditLog(
          saved.id,
          actorId,
          auditAction,
          dto.reasonCode,
          dto.note,
          auditDuration,
          manager,
          auditTargetUserId,
        );

        // The takedown itself — enrolled in this same transaction so a
        // `hide_content`/`remove_content` can never resolve the report and log
        // an audit entry while leaving the reported content live (the P3 gap).
        if (ModerationService.CONTENT_ACTIONS.has(dto.action)) {
          // ENG-446 follow-up: a legacy slug-filed persona report, or one
          // filed with an uppercase persona uuid, canonicalises to the
          // current persona id(s) the same way `revertReportedTakedown` does,
          // so the takedown lands under a key the read paths actually check.
          const takedownSubjectIds =
            await this.resolvePersonaTakedownSubjectIds(manager, report);
          for (const subjectId of takedownSubjectIds) {
            await this.contentModeration.applyAction(manager, {
              subjectType: report.subjectType,
              subjectId,
              action: dto.action as 'hide_content' | 'remove_content',
              actorId,
              reportId: saved.id,
              reasonCode: dto.reasonCode,
              note: dto.note,
            });
          }
        }

        return { saved, enforceResult, auditLogId };
      });

    // Outside the transaction: revocation touches a different aggregate and
    // must not be able to roll the enforcement back if it fails. It is defence
    // in depth anyway — `JwtStrategy` re-reads status per request, so the
    // member is already locked out with or without this. Skipped for
    // `restrict`: a restriction is deliberately not a lockout (see
    // `AccountEnforcementService.enforceAgainstUser`), so signing the member
    // out of every device would be a stronger consequence than the action
    // taken.
    if (enforceResult && enforceResult.kind !== 'restrict') {
      await this.auth.revokeAllForUser(enforceResult.userId);
    }

    // Ban evasion (TS-05). A permanent ban is the enforcement that means "this
    // account is gone", so it is the one that leaves correlation material
    // behind for the invite review queue. Emitted post-commit and deliberately
    // outside the transaction: failing to record a signal must never roll back
    // a ban that has already taken effect.
    //
    // SINCE TS-12 THIS CANNOT FIRE FROM HERE, and the branch is kept so that
    // stays visible rather than becoming a silent hole. `enforceAgainstUser`
    // answers `ban_pending` for a `ban` now: the account has been suspended for
    // the length of a ratification hold and nothing has been removed. The emit
    // moved to `BanRatificationService.decide`, which runs it at the instant a
    // second moderator confirms the ban, because "this account is gone" is only
    // true then. Emitting on the hold would seed the invite review queue with
    // correlation material about members whose bans lapse unratified.
    if (enforceResult && enforceResult.kind === 'ban') {
      const removed: AccountRemovedEvent = {
        userId: enforceResult.userId,
        removalKind: RemovalKind.PlatformBan,
        communityId: null,
        removedAt: new Date(),
      };
      this.eventEmitter.emit(ACCOUNT_REMOVED, removed);
    }

    // TS-12. Tell the ban-ratifications queue a hold is waiting, but only when
    // this report OPENED it: `enforceAgainstUser` is idempotent per member, so
    // a report that joined an already-pending hold has nothing new to tell
    // staff. Post-commit and best effort: `announce` catches everything
    // internally, so a notification failure can never undo the enforcement.
    // The proposing moderator (`actorId`) is excluded: they cannot be the
    // hold's second signature, so telling them it is waiting is noise.
    if (
      enforceResult?.kind === 'ban_pending' &&
      enforceResult.isNewBanHold &&
      enforceResult.ratificationId
    ) {
      await this.adminQueueNotifications.announce(
        AdminQueueKey.BanRatifications,
        enforceResult.ratificationId,
        [actorId],
      );
    }

    await this.notifyReporterOfOutcomeBestEffort(saved, actorId);

    // Tell the *sanctioned member* the outcome and why (warn/suspend/ban) — the
    // gap the audit named. Best-effort, post-commit, same as the reporter path.
    // PRD-458: a takedown tells the content's author too, through the same
    // notification, carrying the audit row id for the appeal deep link.
    await this.notifyModerationOutcome(
      actorId,
      dto,
      ModerationService.CONTENT_ACTIONS.has(dto.action)
        ? await this.resolveContentAuthorTarget(report)
        : await this.resolveOutcomeTarget(report, dto, enforceResult),
      enforceResult?.kind,
      auditLogId,
    );

    // `hasFullReportVisibility` is false exactly when the caller authorized
    // through the community-mod carve-out below (never through the platform
    // Moderator/Admin fast path) — `toRow` uses it to withhold the
    // reporter/reported/assigned-moderator detail a community mod has no
    // business seeing (see `assertCanActOnReport`'s doc comment: "This grants
    // no report visibility").
    return this.toRow(saved, false, hasFullReportVisibility);
  }

  /**
   * Authorization for `actOnReport`, called after the report is resolved so a
   * community mod's own community can be checked against the real subject.
   * Returns whether the caller authorized as platform staff — `actOnReport`
   * uses this to decide how much of the report `toRow` may disclose back to
   * them.
   *
   * A platform Moderator/Admin may take any action on any report, unchanged,
   * and gets the full response (`true`). Everything else is a narrow,
   * community-scoped carve-out over three actions
   * ({@link COMMUNITY_MOD_ACTIONS}) on a report whose subject resolves to
   * something inside the community they own or moderate: a post, a reply, or
   * (TS-13) a photograph in the album of a gathering that community hosts. On
   * a photograph the carve-out is one action wide, `escalate`, because a
   * community moderator has no permitted read of the image (TS-14, see
   * {@link SUBJECT_TYPES_A_COMMUNITY_MOD_CANNOT_SEE}). It gets back `false`. Everyone else, including a community mod acting outside
   * their own community or against a report that belongs to no community
   * (member, message, venue, a photo from a gathering with no community, ...),
   * is forbidden. This grants no report *visibility*: `GET /mod/reports` and
   * `GET /mod/reports/:id` are untouched and still require the platform role,
   * and the community-mod carve-out's own PATCH response is redacted by
   * `toRow` using the `false` returned here.
   *
   * ROUTING A REPORT HERE TAKES IT AWAY FROM NOBODY. There is no hand-off and
   * no exclusive ownership: `list` never filters a report out of the platform
   * queue on the ground that a community could handle it, so every report a
   * community moderator may now act on is still sitting in
   * `GET /mod/reports` for staff, still counted by `computeCounts`, and still
   * carrying its own SLA clock. That matters most for the exact reports this
   * subject type exists for. `outing` and `doxxing` are
   * `ReportSeverity.Emergency` with a one-hour `slaDueAt`, and
   * {@link assertCommunityModMaySettle} refuses a community moderator every
   * action on them except `escalate`, so an emergency-band photo report is
   * decided by trained staff and by nobody else. Since TS-14 that is true of
   * EVERY photo report at every severity, for a second reason: the image
   * itself is unreadable to a community moderator. What routing a photo report
   * to a community buys is local context and speed on the way to staff, never
   * a local verdict.
   */
  private async assertCanActOnReport(
    report: Report,
    actorId: string,
    actorRole: string,
    action: ModActionCode,
  ): Promise<boolean> {
    // `actorRole` arrives as the JWT claim's plain `string` (see
    // `CurrentUserData.role`) — cast once here to compare against the enum,
    // same pattern as `HousingModerationGuard`/`PlatformLockdownGuard`.
    const role = actorRole as UserRole;
    if (role === UserRole.Moderator || role === UserRole.Admin) {
      // SEC-31: the platform-staff twin of the community-mod own-content check
      // below, and wider than it: a staff member may take NO action on a
      // report about themselves or their own content, `escalate` included,
      // because every action here also hands them the full report back.
      await this.assertReportNotAboutActor(report, actorId);
      return true;
    }

    if (ModerationService.COMMUNITY_MOD_ACTIONS.has(action)) {
      // The carve-out is narrower than the role check above in four ways:
      //  - only while the report is still OPEN (BE-COM-03). A report a PLATFORM
      //    moderator escalated is out of a community mod's hands by definition:
      //    `escalated` means "send this up", and letting the community it came
      //    from close it undoes that decision.
      //  - never at EMERGENCY severity, except to escalate it (TS-07), and
      //    never on a subject they cannot see, again except to escalate it
      //    (TS-14, `event_photo` today). Both live in
      //    `assertCommunityModMaySettle`.
      //  - never on their OWN content, for the two actions that settle the
      //    report. `isOwnerOrMod` says the actor moderates the community, not
      //    that they are impartial about this report; a community moderator
      //    reported for their own post could otherwise close the report about
      //    themselves in one call, platform-wide.
      //  - on an `event_photo`, never when they run the gathering the photo is
      //    in either (TS-13). The album is the organizers' to publish, so a
      //    host closing a report about it is the same self-dealing.
      //  - only for a post, a reply or a gathering photo inside a community
      //    they moderate.
      if (report.status !== ReportStatus.Open) {
        throw new ForbiddenException(
          'This report is no longer open to a community moderator. Platform staff will decide it.',
        );
      }
      ModerationService.assertCommunityModMaySettle(report, action);
      const communityId = await this.communityIdForReportSubject(report);
      if (
        communityId &&
        (await this.communityMembership.isOwnerOrMod(communityId, actorId))
      ) {
        // Escalating is the one action that hands the report to somebody else
        // rather than settling it, so it stays available on the moderator's
        // own content: sending a report about yourself upward is never
        // self-dealing, and blocking it would leave that report stuck.
        if (action !== 'escalate') {
          const subjectAuthorId = await this.authorIdForReportSubject(report);
          if (subjectAuthorId === actorId) {
            throw new ForbiddenException(
              'You cannot close a report about your own content. Platform staff will decide it.',
            );
          }
          // TS-13: a photograph has a second conflicted party a post does not,
          // and the author check above cannot see them. See
          // `assertNotOrganiserOfReportedPhoto`, which also records the party
          // no check can see: the person depicted.
          await this.assertNotOrganiserOfReportedPhoto(report, actorId);
        }
        return false;
      }
    }

    throw new ForbiddenException(
      "Requires a moderator or admin role, or ownership/moderation of the report's community to dismiss, remove or escalate it.",
    );
  }

  /**
   * SEC-31: whether ONE report is about `actorId`: a `member` report naming
   * them, or a report on something they authored, as the shared subject
   * resolver reads the author (a post's writer, a message's sender, a
   * listing's or identity's owner, a group's seated owner, and so on).
   *
   * Platform staff had no such check, so a reported moderator or admin could
   * read the reporter's name on a non-anonymous report about themselves and
   * close it. The community-mod carve-out already refused its own-content
   * case; this is the same rule for staff, applied to reading as well as
   * acting.
   *
   * An ambiguous `review` subject names one of its two authors (see
   * `ReportSubjectResolution.isAuthorAmbiguous`). A match on that candidate
   * still counts here: they are a party to the exchange either way, and the
   * cost of a false match is only that a colleague handles the report.
   *
   * LONE STAFF. Nothing here yields when no other staff member exists. The
   * report stays in the queue for every Moderator and Admin who is not its
   * subject, and the moment a second staff member is appointed it is in front
   * of them with its SLA clock still running. Showing it to its own subject
   * because nobody else is around would undo the whole protection, and the
   * reporter's name is the thing being protected.
   */
  async isReportAboutActor(report: Report, actorId: string): Promise<boolean> {
    if (ModerationService.namesActorAsMember(report, actorId)) return true;
    const [resolution, staffUserIdsByReportId] = await Promise.all([
      this.subjectResolver.resolve(report),
      this.businessStaffUserIdsByReportId([report]),
    ]);
    return ModerationService.isSubjectOfReport(
      report,
      resolution,
      staffUserIdsByReportId.get(report.id) ?? [],
      actorId,
    );
  }

  /** Throws {@link reportAboutActorRefusal} when the report is about `actorId`. */
  async assertReportNotAboutActor(
    report: Report,
    actorId: string,
  ): Promise<void> {
    if (await this.isReportAboutActor(report, actorId)) {
      throw reportAboutActorRefusal();
    }
  }

  /**
   * Batched {@link isReportAboutActor} for a page: the ids of the reports in
   * `reports` that are about `actorId`, in one resolver pass and one staff
   * lookup per business subject type (see
   * {@link businessStaffUserIdsByReportId}), so a queue page or a 5000-row
   * audit export never runs a query per report. Public so the other staff
   * read paths (the audit feed, a member's page) apply the very same rule.
   */
  async reportIdsAboutActor(
    reports: Report[],
    actorId: string,
  ): Promise<Set<string>> {
    const aboutActor = new Set<string>();
    if (!reports.length) return aboutActor;
    const [resolutions, staffUserIdsByReportId] = await Promise.all([
      this.subjectResolver.resolveMany(reports),
      this.businessStaffUserIdsByReportId(reports),
    ]);
    for (const report of reports) {
      if (
        ModerationService.isSubjectOfReport(
          report,
          resolutions.get(report.id),
          staffUserIdsByReportId.get(report.id) ?? [],
          actorId,
        )
      ) {
        aboutActor.add(report.id);
      }
    }
    return aboutActor;
  }

  /**
   * The rule behind {@link isReportAboutActor}, given the report's subject
   * resolution and its business staff. `actorId` is the report's subject
   * when any of these name them:
   *
   *  - a `member` report filed against their user id;
   *  - the resolver's author of the reported thing;
   *  - when the resolver finds no author (the content was deleted after the
   *    filing), the filing-time snapshot (`snapshotSubjectUserIds`);
   *  - for a business or persona, everyone who staffs it: the mailbox staff
   *    of a reported identity, and the owner, co-managers, team or co-owners
   *    of a reported listing, company or persona
   *    ({@link businessStaffUserIdsByReportId}). A business is answered for
   *    by a team, the same reasoning the report notifications listener
   *    applies when it keeps a business's own staff off a report's fan-out.
   */
  private static isSubjectOfReport(
    report: Report,
    resolution: ReportSubjectResolution | undefined,
    staffUserIds: string[],
    actorId: string,
  ): boolean {
    if (ModerationService.namesActorAsMember(report, actorId)) return true;
    if (
      isSubjectBySnapshotOrAuthor(
        resolution?.authorUserId,
        report.evidence,
        actorId,
      )
    ) {
      return true;
    }
    const normalizedActorId = actorId.toLowerCase();
    return staffUserIds.some(
      (staffUserId) => staffUserId.toLowerCase() === normalizedActorId,
    );
  }

  /**
   * Everyone who staffs the business or persona each report is about, keyed
   * by report id, read without creating anything:
   *
   *  - `identity`: the reported mailbox identity itself.
   *  - `listing` / `business`, `company`, `subprofile`: that entity's existing
   *    mailbox identity, found for every such report on the page in ONE
   *    statement per subject type, addressed the way the subject resolver
   *    addresses each (slug, and uuid or slug for a persona).
   *
   * Then `IdentitiesService.staffUserIds` once per DISTINCT identity (the
   * owner plus co-managers, team or co-owners). An entity with no identity
   * row yet answers nobody here, and the resolver's owner still covers it.
   * A page with no business subject runs no query at all.
   */
  private async businessStaffUserIdsByReportId(
    reports: Report[],
  ): Promise<Map<string, string[]>> {
    const identityIdByReportId = new Map<string, string>();
    for (const report of reports) {
      if (
        report.subjectType === ReportSubjectType.Identity &&
        UUID_RE.test(report.subjectId)
      ) {
        identityIdByReportId.set(report.id, report.subjectId.toLowerCase());
      }
    }

    const lookups: Array<{
      subjectTypes: ReportSubjectType[];
      sql: string;
    }> = [
      {
        subjectTypes: [ReportSubjectType.Listing, ReportSubjectType.Business],
        sql: `SELECT l.slug AS "slugKey", NULL::text AS "idKey", i.id AS "identityId"
                FROM identities i
                JOIN listings l ON l.id = i.listing_id
               WHERE l.slug = ANY($1::varchar[])`,
      },
      {
        subjectTypes: [ReportSubjectType.Company],
        sql: `SELECT c.slug AS "slugKey", NULL::text AS "idKey", i.id AS "identityId"
                FROM identities i
                JOIN companies c ON c.id = i.company_id
               WHERE c.slug = ANY($1::varchar[])`,
      },
      {
        subjectTypes: [ReportSubjectType.Subprofile],
        sql: `SELECT s.slug AS "slugKey", s.id::text AS "idKey", i.id AS "identityId"
                FROM identities i
                JOIN subprofiles s ON s.id = i.subprofile_id
               WHERE s.slug = ANY($1::varchar[])
                  OR s.id::text = ANY($1::varchar[])`,
      },
    ];
    await Promise.all(
      lookups.map(async ({ subjectTypes, sql }) => {
        const typedReports = reports.filter((report) =>
          subjectTypes.includes(report.subjectType),
        );
        if (!typedReports.length) return;
        const subjectKeys = [
          ...new Set(
            typedReports.flatMap((report) => [
              report.subjectId,
              report.subjectId.toLowerCase(),
            ]),
          ),
        ];
        const rows = await this.dataSource.query<
          { slugKey?: unknown; idKey?: unknown; identityId?: unknown }[]
        >(sql, [subjectKeys]);
        for (const report of typedReports) {
          const match = rows.find(
            (row) =>
              row.slugKey === report.subjectId ||
              row.idKey === report.subjectId.toLowerCase(),
          );
          if (typeof match?.identityId === 'string') {
            identityIdByReportId.set(report.id, match.identityId);
          }
        }
      }),
    );

    const staffByIdentityId = new Map<string, string[]>();
    await Promise.all(
      [...new Set(identityIdByReportId.values())].map(async (identityId) => {
        staffByIdentityId.set(
          identityId,
          await this.identities.staffUserIds(identityId),
        );
      }),
    );
    const staffUserIdsByReportId = new Map<string, string[]>();
    for (const [reportId, identityId] of identityIdByReportId) {
      staffUserIdsByReportId.set(
        reportId,
        staffByIdentityId.get(identityId) ?? [],
      );
    }
    return staffUserIdsByReportId;
  }

  /** `reports` with every report about `actorId` taken out, order kept. */
  private async withoutReportsAboutActor(
    reports: Report[],
    actorId: string,
  ): Promise<Report[]> {
    const aboutActor = await this.reportIdsAboutActor(reports, actorId);
    if (!aboutActor.size) return reports;
    return reports.filter((report) => !aboutActor.has(report.id));
  }

  /**
   * A `member` report filed by user id names the actor directly, with no
   * lookup. Checked before the resolver so the match holds even when the
   * profile row is missing and the resolver answers nothing. A member report
   * filed by profile slug is matched through the resolver's `authorUserId`.
   */
  private static namesActorAsMember(report: Report, actorId: string): boolean {
    return (
      report.subjectType === ReportSubjectType.Member &&
      report.subjectId.toLowerCase() === actorId.toLowerCase()
    );
  }

  /**
   * TS-14: subject types a community moderator may not settle a report about
   * at ANY severity, because they have no permitted way to look at the thing
   * they are being asked to judge. Each entry carries the sentence the refusal
   * says, so a subject type joining this map brings its own true explanation
   * with it.
   *
   * `event_photo` is here because every read path to a reported gathering
   * photograph is closed to a community moderator.
   * `GET /mod/report-photo-evidence/:reportId` is `@Roles(Moderator, Admin)`.
   * `GET /events/:slug/photos` serves the album to that gathering's
   * participants only (host, co-hosts, and members who RSVP'd going).
   * `GET /files/gathering-photos/...` is a session-gated kind and
   * `FilesController` serves it to the member whose id is in the key, so not
   * even platform staff read a photo that way. What reaches a community
   * moderator is the reason code, the gathering's title, the caption, the
   * uploader's name and the reporter's free text. `remove_content` on that
   * evidence pulls the photograph out of the album for everyone, and
   * `dismiss` is platform-wide and terminal. Neither is decidable from a
   * description of a picture.
   *
   * WHY THIS SITS BESIDE THE EMERGENCY RULE INSTEAD OF INSIDE IT. The two
   * refuse for different reasons, and reading one as the other would let a
   * future change to either quietly reopen the case the other was covering.
   * The emergency rule turns on SEVERITY and says "this is too serious to
   * settle locally". This one turns on SUBJECT TYPE and says "you cannot see
   * what you are being asked to judge", so it holds at every severity and for
   * every reason code, including the six non-emergency ones an `event_photo`
   * report carries (`harassment`, `hate_speech`, `discrimination`,
   * `impersonation`, `spam`, `other`) where the emergency rule says nothing.
   *
   * The remedy is deliberately to narrow the ACTION and never to widen the
   * read: nothing here makes a photograph visible to anyone it was not
   * visible to before.
   */
  private static readonly SUBJECT_TYPES_A_COMMUNITY_MOD_CANNOT_SEE: ReadonlyMap<
    ReportSubjectType,
    string
  > = new Map<ReportSubjectType, string>([
    [
      ReportSubjectType.EventPhoto,
      'The reported photograph cannot be shown to you here, so the decision on it belongs to platform staff, who can see the image. Escalate the report and they will pick it up. Add what you know about the event and the people in it to your note, because that travels up with the report.',
    ],
  ]);

  /**
   * The two things the community-mod carve-out will not let a community
   * moderator settle, in one place so a reader learns both at once:
   *
   *  - TS-07, an EMERGENCY report. `report-severity.ts` maps `outing` and
   *    `doxxing` to `ReportSeverity.Emergency`, and both are the report a
   *    community's own moderators are least able to decide: the community
   *    whose mods are the problem, or who are simply out of their depth, could
   *    close it before trained staff ever saw it, and a dismissal is
   *    platform-wide and terminal. The carve-out never guarded against that.
   *    It only guarded against a mod closing a report about their own post.
   *  - TS-14, a report whose subject they cannot see. See
   *    {@link SUBJECT_TYPES_A_COMMUNITY_MOD_CANNOT_SEE} for which subjects and
   *    why the two rules stay distinct.
   *
   * `escalate` is deliberately exempt from both, and is why either refusal can
   * name an alternative rather than being a dead end: the community moderator
   * who finds an outing post, or a photo report they have no way to look at,
   * keeps a way to put it in front of the people who can act on it,
   * immediately. Any rule that joins these must exempt it too, or a report
   * lands in a community queue with nothing its moderators are allowed to do.
   */
  private static assertCommunityModMaySettle(
    report: Report,
    action: ModActionCode,
  ): void {
    // Escalating hands the report to somebody else instead of settling it, so
    // it is never what either rule below is guarding against.
    if (action === 'escalate') return;

    if (report.severity === ReportSeverity.Emergency) {
      throw new ForbiddenException(
        'This report is about outing or doxxing, so it goes to trained platform staff. Escalate it and they will pick it up.',
      );
    }

    const unseeableSubjectRefusal =
      ModerationService.SUBJECT_TYPES_A_COMMUNITY_MOD_CANNOT_SEE.get(
        report.subjectType,
      );
    if (unseeableSubjectRefusal) {
      throw new ForbiddenException(unseeableSubjectRefusal);
    }
  }

  /**
   * The status a report must still be in for an action to land on it, or a
   * 409 when it is already terminal.
   *
   * `resolved` is the end of the line: acting again would re-run enforcement,
   * overwrite the recorded resolution with a different actor and action, and
   * re-notify the reporter about a decision that was already communicated.
   * `open` and `escalated` are both actionable — `escalated -> resolved` is
   * how an escalated report is finally decided — and the value returned here
   * becomes the `WHERE status = ...` guard on the claiming UPDATE, so a
   * concurrent action can't slip between this read and that write.
   */
  private static assertActionableStatus(report: Report): ReportStatus {
    if (report.status === ReportStatus.Resolved) {
      throw new ConflictException('This report has already been resolved.');
    }
    return report.status;
  }

  /**
   * The member who contributed the reported thing, for the
   * conflict-of-interest check on the community-mod carve-out. Null for any
   * other subject type, an unresolvable id, or an erased author. None of those
   * can equal a live `actorId`, so the check fails open to "not your own
   * content" only when there genuinely is no author to match.
   *
   * `event_photo` (TS-13) answers with the photo's UPLOADER and with nothing
   * else. `EVENT_PHOTO_SQL` selects `event_photos.uploader_id`, which is
   * `ON DELETE SET NULL`
   * (`AddEventPhotoAndFeaturedCommunityForeignKeys1785001300000`), so an
   * uploader who erased their account resolves to `null` and the check simply
   * finds nobody to match. It never falls back to the gathering's `host_id`:
   * the host is a different person from the uploader on most albums, and this
   * value decides who may and may not moderate, so answering with the wrong
   * person would either block an impartial moderator or clear a conflicted
   * one. The host is covered separately and explicitly by
   * {@link assertNotOrganiserOfReportedPhoto}.
   *
   * Read through the shared subject resolver rather than a second query of our
   * own: it already resolves this exact column for the queue row, and reusing
   * it keeps one statement as the single definition of "who is behind a
   * photo".
   */
  private async authorIdForReportSubject(
    report: Report,
  ): Promise<string | null> {
    if (report.subjectType === ReportSubjectType.Post) {
      return this.communityMembership.authorIdForPost(report.subjectId);
    }
    if (report.subjectType === ReportSubjectType.Reply) {
      return this.communityMembership.authorIdForReply(report.subjectId);
    }
    if (report.subjectType === ReportSubjectType.EventPhoto) {
      const { authorUserId, isAuthorAmbiguous } =
        await this.subjectResolver.resolve(report);
      // A subject whose author is ambiguous names ONE candidate rather than
      // the answer (see `ReportSubjectResolution.isAuthorAmbiguous`), and a
      // conflict check that matched a candidate would clear or block the
      // wrong moderator. `event_photo` is never ambiguous today, so this
      // stands as a guard for whatever subject type reaches this arm next.
      return isAuthorAmbiguous ? null : authorUserId;
    }
    return null;
  }

  /**
   * TS-13: refuses a community moderator who RUNS the gathering the reported
   * photograph is in.
   *
   * A photo has more interested parties than a post does, and
   * {@link authorIdForReportSubject} can only see one of them. Attaching to an
   * album is organizer-only (`EventPhotosService.attach`), so the album is
   * something the host and co-hosts publish together: a report saying "this
   * picture of me should not be up" is a complaint about the album they run,
   * and letting one of them close it is the same self-dealing the uploader
   * check already refuses. They keep `escalate`, so the report still has
   * somewhere to go in one call.
   *
   * WHAT THIS CHECK STRUCTURALLY CANNOT SEE: the person in the photograph.
   * Nothing in `event_photos` records who is depicted, there are no tags and
   * no face data, and on an `outing` or `doxxing` report the depicted person is
   * usually the reporter, whose identity is withheld from a community
   * moderator by design (`toRow`'s redaction, and `report.anonymous`). So a
   * community moderator who is IN the reported photo and is neither its
   * uploader nor an organizer of the gathering is invisible here and will pass
   * this check. That gap cannot be closed with the data the platform holds,
   * and since TS-14 it no longer has to be: a community moderator may not
   * settle an `event_photo` report at all, at any severity, so being invisibly
   * conflicted on one costs nothing.
   *
   * SINCE TS-14 THIS CANNOT FIRE FROM `assertCanActOnReport`, and it is kept
   * so that stays visible rather than becoming a silent hole (the same reason
   * the `ban` branch in `actOnReport` is kept). Its only caller runs it for
   * `action !== 'escalate'`, and `assertCommunityModMaySettle` now refuses
   * every non-escalate action on an `event_photo` before that line is reached.
   * Take `event_photo` back out of
   * {@link SUBJECT_TYPES_A_COMMUNITY_MOD_CANNOT_SEE} and this check is load
   * bearing again the same instant, with the organizer self-dealing it refuses
   * unchanged.
   *
   * Read through the shared `DataSource` with a parameterized statement rather
   * than by importing `EventsModule`, the same reason
   * `communitySlugForCommunityBan` and `ReportSubjectResolverService` give:
   * the module graph already runs `CommunitiesModule -> ContentModerationModule
   * <- this module`, and reaching the other way would close a real cycle.
   */
  private async assertNotOrganiserOfReportedPhoto(
    report: Report,
    actorId: string,
  ): Promise<void> {
    if (report.subjectType !== ReportSubjectType.EventPhoto) return;
    // `reports.subject_id` is a varchar that carries slugs as well as uuids,
    // so a non-uuid value must never reach a uuid-typed comparison. Same guard
    // `CommunityMembershipService.communityIdForPost` and the resolver apply.
    if (!UUID_RE.test(report.subjectId)) return;

    const rows = await this.dataSource.query<{ one: number }[]>(
      `SELECT 1 AS "one"
         FROM event_photos ep
         JOIN events e ON e.id = ep.event_id
        WHERE ep.id = $1::uuid
          AND (
            e.host_id = $2::uuid
            OR EXISTS (
              SELECT 1
                FROM event_cohosts ec
               WHERE ec.event_id = e.id
                 AND ec.user_id = $2::uuid
            )
          )
        LIMIT 1`,
      [report.subjectId, actorId],
    );
    if (rows.length) {
      throw new ForbiddenException(
        'You cannot close a report about a photo from an event you host. Platform staff will decide it.',
      );
    }
  }

  /**
   * Resolves a report's `subjectType`/`subjectId` to the community that owns
   * the reported thing, for the three subject types that live INSIDE a
   * community: a `post`, a `reply`, and (TS-13) an `event_photo` in the album
   * of a community-hosted gathering. The post/reply arms mirror the exact
   * resolution pattern `CommunityAutoFreezeService.resolveCommunity` and
   * `CommunityPostsService.listCommunityReports` already establish. A report
   * on the community itself, a member, a message and so on resolves to `null`
   * here, because this carve-out is about content inside a community and the
   * community-as-subject case is a different question.
   *
   * `event_photo` reads `events.community_id` through the shared subject
   * resolver, which already selects it for the queue row. A gathering with no
   * community answers `null` and the report stays platform-only: the community
   * has to be the gathering's own, and it is never inferred from the
   * uploader's memberships, which would hand a report to a room that had
   * nothing to do with the event.
   */
  private async communityIdForReportSubject(
    report: Report,
  ): Promise<string | null> {
    if (report.subjectType === ReportSubjectType.Post) {
      return this.communityMembership.communityIdForPost(report.subjectId);
    }
    if (report.subjectType === ReportSubjectType.Reply) {
      return this.communityMembership.communityIdForReply(report.subjectId);
    }
    if (report.subjectType === ReportSubjectType.EventPhoto) {
      const { communityId } = await this.subjectResolver.resolve(report);
      return communityId;
    }
    return null;
  }

  // POST /mod/reports/bulk — applies one action to many reports, writing an
  // audit log row per report actually found. Unknown ids are silently
  // skipped. Continue-on-error (P0-16): each report is applied in its OWN
  // transaction, so one report failing (e.g. `ban` against a non-member-
  // subject report slipped into a mixed selection) can no longer roll back
  // every other report in the batch — the previous single-transaction
  // implementation meant one bad row silently failed the whole selection. The
  // response now reports both halves instead of a single all-or-nothing list.
  async bulkActOnReports(
    actorId: string,
    dto: ModBulkActionDto,
  ): Promise<{
    updated: string[];
    failed: BulkActionFailure[];
  }> {
    const rows = await this.reports.find({ where: { id: In(dto.ids) } });
    if (!rows.length) return { updated: [], failed: [] };

    const status = statusForAction(dto.action);
    // SEC-31: the bulk route is platform-staff only, so every row gets the
    // same own-report check the single-report path runs, resolved for the
    // whole selection in one pass. A report about the caller lands in
    // `failed` with the coded refusal's sentence and the rest still apply.
    const reportIdsAboutActor = await this.reportIdsAboutActor(rows, actorId);

    const updated: string[] = [];
    const failed: BulkActionFailure[] = [];
    // Each report paired with its enforcement result, so the post-commit pass
    // can revoke sessions AND notify the right member with the right expiry —
    // only for the reports that actually committed.
    const outcomes: Array<{
      report: Report;
      enforceResult: {
        userId: string;
        suspendedUntil: Date | null;
        kind: 'suspend' | 'ban' | 'restrict' | 'ban_pending';
        ratificationId?: string;
        isNewBanHold?: boolean;
      } | null;
      // The audit row this report's action wrote (ENG-480), for the appeal
      // deep link on the member's notification.
      auditLogId: string;
    }> = [];

    for (const report of rows) {
      try {
        if (reportIdsAboutActor.has(report.id)) {
          throw reportAboutActorRefusal();
        }
        // Same state machine as the single-report path (BE-COM-03). A report
        // already `resolved` is terminal, and a mixed selection that happens
        // to include one must not silently re-enforce against its subject —
        // it lands in `failed` with a reason, which is exactly what this
        // method's continue-on-error contract is for.
        const expectedStatus = ModerationService.assertActionableStatus(report);
        // ENG-484, inside the per-report `try` so a mixed batch lands the
        // refused rows in `failed` and still actions the rest.
        ModerationService.assertContentActionSupported(report, dto.action);
        const { enforceResult, auditLogId } = await this.dataSource.transaction(
          async (manager) => {
            // Race-safe claim before any consequence — see `actOnReport`.
            const claimed = await manager.update(
              Report,
              { id: report.id, status: expectedStatus },
              { status },
            );
            if (claimed.affected !== 1) {
              throw new ConflictException(
                'This report has already been actioned by someone else.',
              );
            }

            const enforceResult =
              await this.accountEnforcement.enforceAgainstUser(
                manager,
                report,
                dto,
                actorId,
              );

            // TS-12, and the half of it that matters most: a bulk `ban` across
            // 100 reports opens 100 ratification HOLDS, never 100 removals.
            // `enforceAgainstUser` is idempotent per member, so thirty reports
            // about one person join one hold rather than stacking thirty. The
            // audit row on each report says the ban is pending.
            const auditAction =
              enforceResult?.kind === 'ban_pending'
                ? BAN_PENDING_AUDIT_ACTION
                : dto.action;
            const auditDuration =
              enforceResult?.kind === 'ban_pending'
                ? (enforceResult.suspendedUntil?.toISOString() ?? undefined)
                : dto.duration;

            report.status = status;
            if (status === ReportStatus.Resolved) {
              await this.applyResolution(
                report,
                actorId,
                dto,
                enforceResult,
                auditAction,
                auditDuration,
              );
            }
            await manager.save(report);

            // Same member attribution as the single-report path (ENG-480).
            const auditTargetUserId = await this.auditTargetUserIdFor(
              report,
              dto,
              enforceResult,
            );
            const auditLogId = await this.audit.writeAuditLog(
              report.id,
              actorId,
              auditAction,
              dto.reasonCode,
              dto.note,
              auditDuration,
              manager,
              auditTargetUserId,
            );

            if (ModerationService.CONTENT_ACTIONS.has(dto.action)) {
              // Same canonicalisation as the single-report path above.
              const takedownSubjectIds =
                await this.resolvePersonaTakedownSubjectIds(manager, report);
              for (const subjectId of takedownSubjectIds) {
                await this.contentModeration.applyAction(manager, {
                  subjectType: report.subjectType,
                  subjectId,
                  action: dto.action as 'hide_content' | 'remove_content',
                  actorId,
                  reportId: report.id,
                  reasonCode: dto.reasonCode,
                  note: dto.note,
                });
              }
            }

            return { enforceResult, auditLogId };
          },
        );

        outcomes.push({ report, enforceResult, auditLogId });
        updated.push(report.id);
      } catch (error) {
        const code = refusalCodeOf(error);
        failed.push({
          id: report.id,
          reason: error instanceof Error ? error.message : 'Unknown error',
          ...(code ? { code } : {}),
        });
      }
    }

    // Same `restrict` carve-out as the single-report path above: a restriction
    // is deliberately not a lockout, so it must not sign the member out of
    // every device.
    const suspendedUserIds = outcomes
      .filter((outcome) => outcome.enforceResult?.kind !== 'restrict')
      .map((outcome) => outcome.enforceResult?.userId)
      .filter((userId): userId is string => Boolean(userId));
    for (const userId of new Set(suspendedUserIds)) {
      await this.auth.revokeAllForUser(userId);
    }

    // TS-12. Same rule as the single-report path: announce a ban-ratification
    // hold only for the report that OPENED it. `enforceAgainstUser` is
    // idempotent per member and this loop runs the reports sequentially (each
    // in its own committed transaction above), so of thirty reports about the
    // same member exactly one carries `isNewBanHold: true` and the other
    // twenty-nine correctly announce nothing.
    for (const { enforceResult } of outcomes) {
      if (
        enforceResult?.kind === 'ban_pending' &&
        enforceResult.isNewBanHold &&
        enforceResult.ratificationId
      ) {
        await this.adminQueueNotifications.announce(
          AdminQueueKey.BanRatifications,
          enforceResult.ratificationId,
          [actorId],
        );
      }
    }

    // Notify each sanctioned member of the outcome — one row per report, so a
    // member named in several reports of the same batch hears about each. Same
    // best-effort, post-commit contract as the single-report path. Only for
    // reports that actually committed — `outcomes` never carries a failed one.
    //
    // Each REPORTER hears too, through the same method the single-report path
    // uses. Batch-actioning a queue is how most reports are actually closed, so
    // leaving this out meant the majority of reporters got nothing at all — see
    // `notifyReporterOfOutcomeBestEffort` for what they are and are not told.
    //
    // PRD-458: a takedown reaches the content's author, same as the
    // single-report path.
    for (const { report, enforceResult, auditLogId } of outcomes) {
      await this.notifyModerationOutcome(
        actorId,
        dto,
        ModerationService.CONTENT_ACTIONS.has(dto.action)
          ? await this.resolveContentAuthorTarget(report)
          : await this.resolveOutcomeTarget(report, dto, enforceResult),
        enforceResult?.kind,
        auditLogId,
      );
      await this.notifyReporterOfOutcomeBestEffort(report, actorId);
    }

    return { updated, failed };
  }

  /**
   * The member an outcome notification should reach, plus a suspension's expiry
   * when there is one.
   *
   * `warn` does no account enforcement (so `enforceResult` is null for it), so
   * it resolves the member itself: the reported member on a `member` report,
   * and the AUTHOR of the reported content on every other subject type
   * (TS-02). Before that, a `warn` on a post, reply, message, comment or review
   * — most of the queue — closed the report and logged "warned" while notifying
   * nobody at all, so the team believed it was running a graduated ladder while
   * the member heard nothing. `suspend`/`ban`/`restrict` reuse the account the
   * enforcement already landed on, carrying its expiry (`null` = permanent
   * ban). Any non-outcome action yields null.
   *
   * A `warn` WITH NO ONE TO WARN NOW REFUSES rather than resolving the report
   * quietly. Half of TS-02 was fixed and half was left: a `warn` on a subject
   * with no resolvable author still returned `null` here, so the report closed,
   * the audit row said "warned", `resolutionNotified` correctly omitted
   * `member`, and absolutely nobody was told anything. From the moderator's
   * side that is indistinguishable from a warning that landed. It is the same
   * failure `enforceAgainstUser` refuses for `restrict`/`suspend`/`ban`, minus
   * the 400, so it gets the 400 too, including the ambiguous case, where a
   * `warn` on a review that carries the reviewed party's reply would otherwise
   * tell the reviewer that their conduct was a problem for words the reviewed
   * party wrote.
   *
   * ORDERING NOTE: `warn` always resolves a report (`statusForAction`), so
   * `applyResolution` is the FIRST caller and it runs inside the action's
   * transaction. The refusal therefore rolls the whole action back before the
   * post-commit callers here are ever reached. Anything added to
   * {@link OUTCOME_ACTIONS} that does NOT resolve its report must be checked
   * against that.
   */
  private async resolveOutcomeTarget(
    report: Report,
    dto: { action: ModActionCode },
    enforceResult: { userId: string; suspendedUntil: Date | null } | null,
  ): Promise<{ userId: string; expiresAt: Date | null } | null> {
    if (!ModerationService.OUTCOME_ACTIONS.has(dto.action)) return null;
    if (dto.action === 'warn') {
      const resolution = await this.subjectResolver.resolve(report);
      // Two people could have written what was reported and the report does
      // not say which. See `ReportSubjectResolution.isAuthorAmbiguous`.
      if (resolution.isAuthorAmbiguous) {
        throw enforcementTargetUnresolved(
          'ambiguous_authors',
          report.subjectType,
        );
      }
      if (!resolution.authorUserId) {
        throw enforcementTargetUnresolved('no_account', report.subjectType);
      }
      return { userId: resolution.authorUserId, expiresAt: null };
    }
    return enforceResult
      ? {
          userId: enforceResult.userId,
          expiresAt: enforceResult.suspendedUntil,
        }
      : null;
  }

  /**
   * PRD-458. The author a `hide_content` / `remove_content` should be told
   * about, or null when there is nobody to tell.
   *
   * NEVER REFUSES, unlike a `warn` in {@link resolveOutcomeTarget}. An
   * unclaimed listing has no author and an ambiguous subject (a question and
   * the answer under it) has two, and the takedown is still the right call on
   * both: the content comes down and nobody is told. Telling one of two
   * candidate authors would tell the wrong person half the time.
   *
   * A lookup failure also answers null. This runs post-commit on both action
   * paths, where the takedown has already landed and must not turn into a 500.
   */
  private async resolveContentAuthorTarget(
    report: Report,
  ): Promise<{ userId: string; expiresAt: null } | null> {
    try {
      const resolution = await this.subjectResolver.resolve(report);
      if (resolution.isAuthorAmbiguous || !resolution.authorUserId) {
        return null;
      }
      return { userId: resolution.authorUserId, expiresAt: null };
    } catch {
      return null;
    }
  }

  /**
   * ENG-480. The member an action's audit row should name in `targetUserId`.
   *
   *  - An account enforcement (`restrict`, `suspend`, a `ban` hold) names the
   *    account it actually landed on.
   *  - `warn`, `hide_content` and `remove_content` name the author of the
   *    reported thing (a `member` subject resolves to the member), and nobody
   *    when two people could have written it.
   *  - `dismiss` and `escalate` name nobody: no decision landed on a person.
   *
   * Without this a sanction decided on a content report carried no member at
   * all, so the author's appeal could not find it and the admin member drawer
   * never listed it.
   */
  private async auditTargetUserIdFor(
    report: Report,
    dto: { action: ModActionCode },
    enforceResult: { userId: string } | null,
  ): Promise<string | null> {
    if (enforceResult?.userId) return enforceResult.userId;
    if (
      dto.action !== 'warn' &&
      !ModerationService.CONTENT_ACTIONS.has(dto.action)
    ) {
      return null;
    }
    const target = await this.resolveContentAuthorTarget(report);
    return target?.userId ?? null;
  }

  /**
   * ENG-484. Refuses a takedown on a subject type nothing reads a takedown
   * for. See {@link CONTENT_TAKEDOWN_SUBJECT_TYPES}. Runs before any
   * transaction opens, so a refused action changes nothing.
   */
  private static assertContentActionSupported(
    report: Report,
    action: ModActionCode,
  ): void {
    if (
      ModerationService.CONTENT_ACTIONS.has(action) &&
      !ModerationService.CONTENT_TAKEDOWN_SUBJECT_TYPES.has(report.subjectType)
    ) {
      throw contentActionUnsupported(report.subjectType);
    }
  }

  /**
   * Writes the resolution block (COM-7) onto `report` IN PLACE — mutates the
   * entity the caller is about to `manager.save()`, rather than returning a
   * value, so `actOnReport`/`bulkActOnReports` can call this right where they
   * already set `report.status = statusForAction(...)` and fold it into the
   * same save. Only called when the action actually resolves the report
   * (never for `escalate`).
   *
   * `notified` is computed from the same facts the post-commit notification
   * pass below uses — a target resolves (member) and/or the report has a
   * reachable, non-self reporter — so the resolution block can never claim a
   * party was notified that `notifyModerationOutcome`/the reporter-notify
   * block wouldn't actually reach. It does not depend on whether that
   * best-effort send later succeeds, matching how those notifications are
   * already "fire and don't roll back the decision" (see their own doc
   * comments).
   */
  private async applyResolution(
    report: Report,
    actorId: string,
    dto: {
      action: ModActionCode;
      reasonCode: ReasonCode;
      note?: string;
      duration?: string;
    },
    enforceResult: { userId: string; suspendedUntil: Date | null } | null,
    // What the trail should RECORD, which is not always what the moderator
    // asked for: a `ban` waiting on ratification is recorded as
    // `ban_pending_ratification` with the hold's expiry, so the resolved
    // report's outcome badge cannot claim a member was removed while a second
    // moderator has yet to confirm it (TS-12). Defaults to the action itself.
    recordedAction: string = dto.action,
    recordedDuration: string | undefined = dto.duration,
  ): Promise<void> {
    // Resolved from the action the moderator ASKED for, never the recorded one:
    // this decides WHO hears about the outcome, and a pending ban still lands
    // on the same member a full ban would have.
    // PRD-458: a takedown now tells the content's author, so `member` is
    // listed whenever that author resolves, from the same lookup the
    // post-commit notification uses.
    const outcomeTarget = ModerationService.CONTENT_ACTIONS.has(dto.action)
      ? await this.resolveContentAuthorTarget(report)
      : await this.resolveOutcomeTarget(report, dto, enforceResult);

    const notified: ResolutionNotifiedParty[] = [];
    if (outcomeTarget && outcomeTarget.userId !== actorId) {
      notified.push('member');
    }
    if (report.reporterId && report.reporterId !== actorId) {
      notified.push('reporter');
    }

    report.resolvedAt = new Date();
    report.resolutionActorId = actorId;
    report.resolutionAction = recordedAction;
    report.resolutionDuration = recordedDuration ?? null;
    report.resolutionNote = dto.note ?? null;
    report.resolutionNotified = notified;
  }

  /**
   * Tell the REPORTER that the thing they reported has been dealt with.
   *
   * Reporting used to be a one-way door on the bulk path: `actOnReport` sent
   * this, `bulkActOnReports` did not, so whether a reporter ever heard anything
   * depended on whether a moderator happened to tick their row in a batch. Worse,
   * `applyResolution` wrote `'reporter'` into `resolutionNotified` either way,
   * so the resolved report claimed a message had gone out that nothing had sent.
   * Both paths now call this one method, which is also what keeps that claim
   * honest.
   *
   * WHAT THE REPORTER IS TOLD: that their report reached an outcome, which of
   * their reports it was (`reportId` plus the display `reference` they already
   * saw on `GET /reports/mine`), the subject type they themselves chose when
   * filing, and whether it was `resolved` or `escalated`.
   *
   * WHAT THEY ARE DELIBERATELY NOT TOLD: the moderator's identity
   * (`resolutionActorId`), the action taken (`resolutionAction`/
   * `resolutionDuration`), the moderator's internal note (`resolutionNote`), and
   * anything at all about the reported party. A reporter is owed the knowledge
   * that they were heard; they are not owed a consequence report on another
   * member, which would turn the report form into a way to probe whether someone
   * has been sanctioned.
   *
   * Skipped for an anonymous filing with no `reporterId` to reach and when the
   * acting moderator is the reporter. No actor is passed, so this bypasses the
   * block/mute filter and the per-type preference gate exactly like
   * `notifyModerationOutcome`: the outcome of your own report is the platform's
   * word, not a member action. Best-effort and post-commit, so a notification
   * failure can never roll back a decision that has already committed.
   */
  private async notifyReporterOfOutcomeBestEffort(
    report: Report,
    actorId: string,
  ): Promise<void> {
    if (!report.reporterId || report.reporterId === actorId) return;
    try {
      await this.notifications.create(
        report.reporterId,
        NotificationType.ReportResolved,
        {
          source: 'report',
          reportId: report.id,
          reference: formatReportReference(report),
          subjectType: report.subjectType,
          outcome: report.status,
        },
      );
    } catch {
      // Intentionally ignored — the report action already committed.
    }
  }

  /**
   * Tell the sanctioned member what happened and why — the exact gap the audit
   * named ("a warned/suspended member has no idea why").
   *
   * No actor is passed, so `notifications.create` bypasses the block/mute filter
   * and the per-type preference gate (there is deliberately no toggle for
   * moderation outcomes) and always writes: a moderation outcome is the
   * platform's word, not a member action. The moderator's `note` — documented as
   * "the exact member-facing text the member reads" — rides along so the member
   * sees the reason. Best-effort and post-commit: the enforcement already
   * committed and must not roll back on a notification failure.
   */
  private async notifyModerationOutcome(
    actorId: string,
    dto: { action: ModActionCode; reasonCode: ReasonCode; note?: string },
    target: { userId: string; expiresAt: Date | null } | null,
    // The kind of enforcement that actually landed. A `ban` waiting on a
    // second moderator (TS-12) is told to the member as the SUSPENSION it
    // currently is, with the hold's expiry, because that is what is true about
    // their account right now. They hear again, as a ban, if and when a second
    // moderator confirms it (`BanRatificationService.decide`). Telling them
    // they had been banned while the decision is still open would be a
    // statement the software cannot stand behind.
    enforcementKind?: string,
    // The `mod_audit_logs` row the decision wrote (ENG-480). Rides on the
    // payload as `actionId` so the bell opens the appeal form on this exact
    // decision. Omitted from the payload when absent.
    actionId?: string,
  ): Promise<void> {
    // A moderator acting on their own report never notifies themselves.
    if (!target || target.userId === actorId) return;
    const action = enforcementKind === 'ban_pending' ? 'suspend' : dto.action;
    try {
      await this.notifications.create(
        target.userId,
        NotificationType.ModerationOutcome,
        {
          source: 'moderation',
          action,
          reasonCode: dto.reasonCode,
          // KEPT, and unreachable by construction since PRD-287. Every action
          // that gets this far is in `OUTCOME_ACTIONS` or is a takedown
          // (PRD-458), all of them in `MEMBER_FACING_MOD_ACTIONS`, and
          // `RequiresMemberFacingNote` on both
          // `ModActionDto` and `ModBulkActionDto` refuses those without a
          // note of at least `MIN_MEMBER_FACING_NOTE_LENGTH` characters, so
          // `dto.note` is a real sentence here on both paths. The fallback
          // stays because the parameter type is still `note?: string` and a
          // future caller could be added: if one ever is, the member gets an
          // empty `{note}` token rather than the literal placeholder string,
          // which is the less bad of two bad renderings. It is a type guard,
          // and no longer a behaviour anyone should be able to reach.
          note: dto.note ?? '',
          ...(target.expiresAt
            ? { expiresAt: target.expiresAt.toISOString() }
            : {}),
          ...(actionId ? { actionId } : {}),
        },
      );
    } catch {
      // Intentionally ignored — the moderation action already committed.
    }
  }

  // GET /mod/reports/audit?reportId= — the immutable trail for one report,
  // oldest first. Delegates to `ModAuditService`. SEC-31: refused with a
  // reason code when the report is about the caller (`actorId` is always
  // passed by `ModerationController`); an unknown id still answers the empty
  // trail it always did.
  async auditTrail(
    reportId: string,
    actorId?: string,
  ): Promise<AuditEntryDTO[]> {
    if (actorId) {
      const report = await this.reports.findOne({ where: { id: reportId } });
      if (report) await this.assertReportNotAboutActor(report, actorId);
    }
    return this.audit.auditTrail(reportId);
  }

  // GET /mod/audit — the global, cross-report moderation audit feed for the
  // admin governance "Audit" tab. Delegates to `ModAuditService`.
  // SEC-31: `actorId` (always passed by `ModerationController`) keeps every
  // row tied to a report about the viewer out of their feed; see
  // `auditFeedViewer`.
  auditFeed(
    query: AuditFeedQuery,
    actorId?: string,
  ): Promise<AuditFeedResponseDTO> {
    return this.audit.auditFeed(query, this.auditFeedViewer(actorId));
  }

  // GET /mod/audit.csv — the same filtered audit feed rendered as a CSV
  // attachment for the governance "Audit" tab's export (P3-8). Delegates to
  // `ModAuditService`.
  auditFeedCsv(query: AuditFeedQuery, actorId?: string): Promise<string> {
    return this.audit.auditFeedCsv(query, this.auditFeedViewer(actorId));
  }

  /**
   * SEC-31: the audit feed's viewer, carrying this service's own
   * {@link reportIdsAboutActor} rule. `ModAuditService` excludes in SQL the
   * rows it can decide alone (a sanction targeting the viewer, a `member`
   * report against them) and asks this for the rest, one page of report ids
   * at a time. Public for the platform log (`GET /admin/log`), the second
   * staff reader of `mod_audit_logs`, which applies the very same rule.
   */
  auditFeedViewer(actorId?: string): AuditFeedViewer | undefined {
    if (!actorId) return undefined;
    return {
      userId: actorId,
      reportIdsAboutViewer: async (reportIds) => {
        const pageReports = await this.reports.find({
          where: { id: In(reportIds) },
        });
        return this.reportIdsAboutActor(pageReports, actorId);
      },
    };
  }

  /**
   * GET /mod/appeals — the appeals queue, split into the two tabs the published
   * process actually has (TS-11).
   *
   * WHAT THIS REPLACED: one unfiltered, unpaginated `find` capped at 200 rows,
   * newest first, with decided appeals mixed in among the awaiting ones. Newest
   * first is the wrong ordering for a queue with a deadline, because the appeal
   * closest to breaching §05's 7-day window is the OLDEST one, so it sat at the
   * bottom of the list under every appeal that still had a week to run. And a
   * moderator working the queue had to read past decided cases to find the ones
   * that still needed them.
   *
   *  - `awaiting` pages on `sla_due_at` ASC: soonest-due first, so the top of
   *    the list is always the appeal the platform is closest to being late on.
   *  - `decided` pages on the default `(created_at, id) DESC` keyset. It is a
   *    history view, and newest first is the useful order there. It cannot page
   *    on `decided_at` because that column is deliberately NULL for every
   *    appeal decided before it existed (see the entity), and a keyset tuple
   *    comparison against NULL silently drops those rows from every page.
   *
   * Both go through the SAME `cursorPaginate` helper the reports queue uses,
   * with the same millisecond-precision contract behind it, rather than a
   * second pagination scheme that could drift from it.
   */
  async listAppeals(
    query: ListAppealsQuery = {},
    actorId?: string,
  ): Promise<ModAppealsResponse> {
    const tab: ModAppealsTab = query.tab ?? 'awaiting';
    const now = new Date();

    const qb = this.appeals.createQueryBuilder('a');
    // SEC-31: a staff member's own appeals (against a decision about them)
    // stay out of their queue; `reviewAppeal` refuses them too. In SQL, so
    // paging stays exact. `actorId` is always passed by the controller.
    if (actorId) {
      qb.andWhere('(a.appellantId IS NULL OR a.appellantId <> :viewerUserId)', {
        viewerUserId: actorId,
      });
    }
    if (tab === 'awaiting') {
      qb.andWhere('a.status = :awaiting', { awaiting: AppealStatus.Awaiting });
    } else {
      qb.andWhere('a.status != :awaiting', { awaiting: AppealStatus.Awaiting });
    }
    // Overdue only ever narrows the awaiting tab: a decided appeal has no
    // window left to be outside of. Whether it was decided late is a fact its
    // own `decidedAt`/`slaDueAt` pair carries, row by row.
    if (query.filter === 'overdue' && tab === 'awaiting') {
      qb.andWhere('a.slaDueAt < :now', { now });
    }

    const { rows, nextCursor, hasMore } = await cursorPaginate(
      qb,
      query.cursor,
      query.limit ?? DEFAULT_LIMIT,
      'a',
      // `appeals.created_at` is `timestamptz(3)` since
      // `AddAppealDecisionWindows1794920000000`, so the default path orders on
      // the raw column instead of a non-indexable `date_trunc`.
      true,
      tab === 'awaiting'
        ? {
            columnExpr: '"a"."sla_due_at"',
            direction: 'ASC',
            kind: 'date',
            getValue: (row) => row.slaDueAt,
          }
        : undefined,
    );

    const [data, counts] = await Promise.all([
      this.toAppealRows(rows, now),
      this.appealCounts(now),
    ]);
    return { data, pageInfo: { nextCursor, hasMore }, counts };
  }

  /**
   * The three numbers the appeals header shows. Filter-independent, like
   * `computeCounts()` for the reports queue: a tab count that changed when you
   * filtered would stop being a total.
   */
  private async appealCounts(
    now: Date,
  ): Promise<{ awaiting: number; decided: number; overdue: number }> {
    const [awaiting, decided, overdue] = await Promise.all([
      this.appeals.count({ where: { status: AppealStatus.Awaiting } }),
      this.appeals.count({ where: { status: Not(AppealStatus.Awaiting) } }),
      this.appeals.count({
        where: { status: AppealStatus.Awaiting, slaDueAt: LessThan(now) },
      }),
    ]);
    return { awaiting, decided, overdue };
  }

  // POST /appeals — a member (crucially, possibly a SUSPENDED one, via
  // `AppealSubmitGuard`) contests a moderation decision taken on them. Resolves
  // the specific enforcement action being appealed (best-effort), enforces one
  // open appeal per action and one appeal in total on a resolved action
  // (PRD-459), and returns a narrow member-facing acknowledgement.
  async submitAppeal(
    appellantUserId: string,
    dto: CreateAppealDto,
  ): Promise<SubmittedAppealDTO> {
    const now = new Date();
    const target = await this.resolveAppealTarget(
      appellantUserId,
      dto.actionId,
    );

    // One OPEN (awaiting) appeal at a time. Keyed on the resolved action when
    // there is one, else on the appellant alone (a cold appeal with no
    // resolvable action). The `findOne` fast-paths the ordinary case; the
    // partial unique indexes from `1785003500000` are what actually close the
    // check-then-insert race, and the `isUniqueViolation` catch below converts
    // the loser of that race into the same 409.
    const existing = await this.appeals.findOne({
      where: {
        appellantId: appellantUserId,
        status: AppealStatus.Awaiting,
        actionId: target?.actionId ?? IsNull(),
      },
    });
    if (existing) {
      throw new ConflictException(
        'You already have an appeal awaiting review. A moderator will get to it.',
      );
    }

    // PRD-459: each decision can be appealed ONCE, and the appeal's outcome is
    // final. So once this member's appeal on this action has been decided
    // (upheld or overturned), a second one on the same action is refused with
    // a typed 409. Only a resolved action can be counted this way; a cold
    // appeal keeps the awaiting-only rule above.
    //
    // The statuses are listed explicitly as the DECIDED ones. An awaiting
    // appeal is the rule above, and any status added later that ends an appeal
    // without a decision (a withdrawal, say) leaves the member free to file
    // again until someone opts it in here.
    //
    // No unique index backs this check. Deciding an appeal takes a moderator,
    // and the awaiting row is what stops a second filing while it is open, so
    // there is no concurrent-filing race for an index to close.
    if (target) {
      const decidedAppeal = await this.appeals.findOne({
        where: {
          appellantId: appellantUserId,
          actionId: target.actionId,
          status: In([AppealStatus.Upheld, AppealStatus.Overturned]),
        },
      });
      if (decidedAppeal) throw appealAlreadyDecided();
    }

    // TS-11: §05 publishes a 14-day filing window, and nothing enforced it.
    // See `appeal-window.ts` for exactly which instant starts the clock and
    // why it is the audit row's `created_at` rather than the report's
    // `resolved_at` or the notification's timestamp.
    //
    // WHERE THERE IS NO RESOLVABLE ACTION, THERE IS NO DEADLINE. A cold appeal
    // (nothing in `mod_audit_logs` matches this member) is let through
    // untouched, deliberately: the software cannot say when the decision was
    // taken, so it has no honest basis for saying the member is late. Refusing
    // one on an invented deadline would turn a gap in our own record into a
    // refusal aimed at the member.
    //
    // PRD-286: the refusal is TYPED. It used to be a bare `BadRequestException`
    // carrying one prose sentence, which left the appeal form nothing to render
    // but that sentence or a generic failure. It now carries
    // `code: 'APPEAL_WINDOW_CLOSED'` plus the window length, the instant the
    // clock started and the instant it shut, so the screen can say which
    // deadline passed and when, in the member's own language and date format.
    if (target) {
      const closesAt = appealFilingWindowClosesAt(target.actionAt);
      if (!isWithinAppealFilingWindow(target.actionAt, now)) {
        throw appealWindowClosed({
          windowDays: APPEAL_FILING_WINDOW_DAYS,
          decisionTakenAt: target.actionAt,
          closedAt: closesAt,
        });
      }
    }

    try {
      const saved = await this.appeals.save(
        this.appeals.create({
          appellantId: appellantUserId,
          actionId: target?.actionId ?? null,
          reportId: target?.reportId ?? null,
          severity: target?.severity ?? ReportSeverity.Medium,
          // TS-11: hardcoded `null` until now, so every appeal arrived in the
          // moderator queue with no idea which room it came out of. Resolved
          // through the same `ReportSubjectResolverService` the reports queue
          // uses, so an appeal and the report behind it can never disagree
          // about which community they belong to.
          community: target?.community ?? null,
          argument: dto.reason,
          status: AppealStatus.Awaiting,
          // The published 7-day decision window, computed at filing exactly the
          // way `reports.sla_due_at` is computed at report creation.
          slaDueAt: appealDecisionDueAt(now),
          decidedAt: null,
        }),
      );
      // Tell whoever works the appeals queue that one landed. Awaited, but
      // safe to await: `announce` catches everything internally, so a
      // notification failure can never fail the appellant's submission.
      await this.adminQueueNotifications.announce(
        AdminQueueKey.Appeals,
        saved.id,
      );
      return toSubmittedAppealDTO(saved);
    } catch (error) {
      if (
        isUniqueViolation(error, 'UQ_appeals_open_appellant_action') ||
        isUniqueViolation(error, 'UQ_appeals_open_appellant_no_action')
      ) {
        throw new ConflictException(
          'You already have an appeal awaiting review. A moderator will get to it.',
        );
      }
      throw error;
    }
  }

  // GET /appeals/me — the calling member's OWN appeals, most recent first.
  // Reachable by a suspended member (same `AppealSubmitGuard` as `POST
  // /appeals`) since that's exactly who needs to check on a filed appeal.
  // Deliberately returns the narrow `MemberAppealDTO`, never the moderator
  // queue's enriched `AppealDTO` — a self-view has no business seeing an
  // appellant handle (it's already them) or the original moderator's name.
  async listMine(appellantUserId: string): Promise<MemberAppealDTO[]> {
    const rows = await this.appeals.find({
      where: { appellantId: appellantUserId },
      order: { createdAt: 'DESC' },
      take: DEFAULT_LIMIT,
    });
    return rows.map(toMemberAppealDTO);
  }

  /**
   * Resolves which enforcement action a member's appeal is really about, so the
   * appeal lands in the moderator queue with the same context a moderator-side
   * `AppealDTO` carries (`actionId`/`reportId`/`severity`/`community`), and so
   * the 14-day filing window has an instant to be measured from.
   *
   * TWO WAYS AN ACTION BELONGS TO A MEMBER, and TS-11 added the second:
   *
   *  1. Through a `member`-subject REPORT about them. This was the only path,
   *     and it is why every sanction recorded without a report was unappealable
   *     in practice however loudly the Code of Conduct said otherwise.
   *  2. Through `mod_audit_logs.target_user_id` naming them directly. This is
   *     what makes wave 2's community bans (`community_ban_applied`, written
   *     report-less by `community-governance-log.service.ts` with the barred
   *     member in `target_user_id`) and the direct admin restriction from the
   *     member drawer appealable at all. Backed by
   *     `IDX_mod_audit_logs_target_created_at`. Since ENG-480 it is also how a
   *     sanction decided on a CONTENT report (a hidden post, a warned review
   *     author) reaches its author: the queue writes the author as the target.
   *
   * Either way, the report behind the row is loaded for its severity and
   * community. A report found through path 2 is not about the member, so it is
   * loaded only when the row names them (see {@link reportForAppealLog}).
   *
   * Two entry points, both covering both ways:
   *  - `actionId` supplied — the member deep-linked a specific action. Accepted
   *    only if that action is about THEM, by either route (ownership scoping),
   *    and is one of the `APPEALABLE_ACTIONS`. A mismatch is a 403 with no
   *    silent re-resolve, because the member asked to appeal a specific thing.
   *  - no `actionId` — the common locked-out case. Takes the most recent
   *    appealable action against them, whichever route it came by. For a
   *    member whose account is `Suspended` the candidates are only the
   *    `ACCOUNT_LOCKOUT_ACTIONS`, so the appeal lands on the suspension or
   *    ban itself.
   *
   * Returns `null` when nothing resolvable is found (a cold appeal): the appeal
   * still stands, unlinked, rather than being rejected on a lookup miss, and
   * `submitAppeal` deliberately applies no filing deadline to it.
   */
  private async resolveAppealTarget(
    appellantUserId: string,
    actionId?: string,
  ): Promise<{
    actionId: string;
    reportId: string | null;
    severity: ReportSeverity;
    /** When the appealed decision was TAKEN. Starts the 14-day filing clock. */
    actionAt: Date;
    /** The community the decision came out of, as a slug, when there is one. */
    community: string | null;
  } | null> {
    // Reports about this member are addressed by their slug or their userId
    // (see `Report.subjectId`'s doc) — match both.
    const profile = await this.profiles.findOne({
      where: { userId: appellantUserId },
    });
    const memberSubjectIds = profile
      ? [appellantUserId, profile.slug]
      : [appellantUserId];

    const reportsAboutMember = await this.reports.find({
      where: {
        subjectType: ReportSubjectType.Member,
        subjectId: In(memberSubjectIds),
      },
    });
    const reportsById = new Map(
      reportsAboutMember.map((report) => [report.id, report]),
    );

    if (actionId) {
      const log = await this.auditLogs.findOne({ where: { id: actionId } });
      const memberReport =
        log && log.reportId ? reportsById.get(log.reportId) : undefined;
      // The audit row is theirs if it is linked to a report about them OR it
      // names them directly. Either is proof enough that they are appealing a
      // decision made about themselves.
      const isTargetedAtMember = log?.targetUserId === appellantUserId;
      // Being theirs is necessary and still short of enough. Since ENG-480 the
      // bookkeeping rows an appeal decision writes (`appeal_upheld`,
      // `suspension_lifted`, `content_restored`, ...) name the member in
      // `targetUserId` too, so the deep link applies the same
      // `APPEALABLE_ACTIONS` filter the no-`actionId` lookup below does. A
      // decided appeal's own outcome row can never be appealed in its turn.
      const isAppealableAction =
        !!log && APPEALABLE_ACTIONS.includes(log.action);
      if (
        !log ||
        !isAppealableAction ||
        (!memberReport && !isTargetedAtMember)
      ) {
        throw new ForbiddenException(
          'That moderation action is not one you can appeal.',
        );
      }
      return this.describeAppealTarget(
        log,
        await this.reportForAppealLog(log, reportsById, appellantUserId),
      );
    }

    // The two candidate sets, read in parallel and reconciled by recency: a
    // member may hold both a report-backed sanction and a report-less one (a
    // platform warning last month, a community ban yesterday), and the appeal
    // should land on whichever actually happened last.
    //
    // A suspended member only reaches this form through the bare route on the
    // suspended and banned pages, so what they are contesting is the lockout.
    // Since ENG-480 a content sanction names its author too, and a moderator
    // who suspends someone and then removes their posts writes a newer
    // `remove_content` row. Taking that row would start the 14-day clock from
    // it and, once decided, spend the one appeal the action allows, leaving
    // the suspension with no way in. So for them both queries are limited to
    // the lockout actions. A user row that is missing reads as not suspended
    // and keeps the full list.
    const appellant = await this.users.findOne({
      where: { id: appellantUserId },
      select: { id: true, status: true },
    });
    const candidateActions =
      appellant?.status === UserStatus.Suspended
        ? ACCOUNT_LOCKOUT_ACTIONS
        : APPEALABLE_ACTIONS;
    const [latestByReport, latestByTarget] = await Promise.all([
      reportsById.size
        ? this.auditLogs.findOne({
            where: {
              reportId: In([...reportsById.keys()]),
              action: In(candidateActions),
            },
            order: { createdAt: 'DESC' },
          })
        : Promise.resolve(null),
      this.auditLogs.findOne({
        where: {
          targetUserId: appellantUserId,
          action: In(candidateActions),
        },
        order: { createdAt: 'DESC' },
      }),
    ]);

    const candidates = [latestByReport, latestByTarget].filter(
      (log): log is ModAuditLog => log !== null,
    );
    if (!candidates.length) return null;
    const latestAction = candidates.reduce((newest, log) =>
      log.createdAt.getTime() > newest.createdAt.getTime() ? log : newest,
    );

    return this.describeAppealTarget(
      latestAction,
      await this.reportForAppealLog(latestAction, reportsById, appellantUserId),
    );
  }

  /**
   * The report behind an appealed audit row, for the appeal's `reportId`,
   * severity and community (ENG-480).
   *
   * A `member` report about the appellant is already in `reportsById`. Any
   * other report (the post, review or listing a content sanction was decided
   * on) is loaded by id, and only when the row names the appellant in
   * `targetUserId`: that is the proof the decision landed on them, so an
   * appeal can never borrow the context of a report about someone else.
   */
  private async reportForAppealLog(
    log: ModAuditLog,
    reportsById: Map<string, Report>,
    appellantUserId: string,
  ): Promise<Report | null> {
    if (!log.reportId) return null;
    const memberReport = reportsById.get(log.reportId);
    if (memberReport) return memberReport;
    if (log.targetUserId !== appellantUserId) return null;
    const contentReport = await this.reports.findOne({
      where: { id: log.reportId },
    });
    return contentReport ?? null;
  }

  /**
   * Fills in the queue context for one resolved audit row.
   *
   * `severity` comes from the report when there is one. A report-less sanction
   * has no severity of its own, so it takes `Medium` — the entity's own default
   * — rather than an invented one. A community ban is not automatically an
   * emergency, and treating it as one would push it to the top of a queue
   * ordered by exactly that field.
   */
  private async describeAppealTarget(
    log: ModAuditLog,
    report: Report | null,
  ): Promise<{
    actionId: string;
    reportId: string | null;
    severity: ReportSeverity;
    actionAt: Date;
    community: string | null;
  }> {
    const community = report
      ? await this.communitySlugForAppealReport(report)
      : await this.communitySlugForCommunitySanction(log);
    return {
      actionId: log.id,
      reportId: report ? report.id : null,
      severity: report ? report.severity : ReportSeverity.Medium,
      actionAt: log.createdAt,
      community,
    };
  }

  /**
   * The community a report-backed appeal belongs to.
   *
   * A `community`-subject report carries the slug in `subjectId` itself, which
   * is the same short-circuit `toModReportDTO` takes; everything else goes
   * through the shared subject resolver.
   */
  private async communitySlugForAppealReport(
    report: Report,
  ): Promise<string | null> {
    if (report.subjectType === ReportSubjectType.Community) {
      return report.subjectId;
    }
    return this.communitySlugForReport(report);
  }

  /**
   * The community behind a report-less community-level sanction, whichever of
   * the two it is. A bar is found through the `community_bans` row it left; a
   * removal (PRD-28) has no such row by definition, so it is found through the
   * community's own governance log instead. Any other action has no community
   * and says so.
   */
  private async communitySlugForCommunitySanction(
    log: ModAuditLog,
  ): Promise<string | null> {
    if (log.action === COMMUNITY_REMOVAL_AUDIT_ACTION) {
      return this.communitySlugForCommunityRemoval(log);
    }
    return this.communitySlugForCommunityBan(log);
  }

  /**
   * The community behind a report-less community REMOVAL (PRD-28).
   *
   * A removal that lets the member come back writes no `community_bans` row,
   * so the route the bar uses does not exist here. The governance log is the
   * one place that records which room the removal happened in: the audit
   * mirror is written immediately after the `member_removed` entry, in the
   * same call, so the newest such entry for this member is the removal being
   * appealed. Same "most recent wins" rule the bar lookup follows for a member
   * removed from more than one community.
   *
   * Read through the shared `DataSource` with a parameterized statement, for
   * exactly the reason `communitySlugForCommunityBan` gives: importing
   * `CommunitiesModule` here would close a real cycle in the module graph.
   *
   * Returns `null` when nothing matches. An appeal with no community is the
   * state the column was in before TS-11 and is handled everywhere.
   */
  private async communitySlugForCommunityRemoval(
    log: ModAuditLog,
  ): Promise<string | null> {
    if (!log.targetUserId || !UUID_RE.test(log.targetUserId)) {
      return null;
    }
    const rows = await this.dataSource.query<{ slug: string }[]>(
      `SELECT c.slug AS "slug"
         FROM community_governance_log entry
         JOIN communities c ON c.id = entry.community_id
        WHERE entry.target_user_id = $1
          AND entry.action = $2
        ORDER BY entry.created_at DESC
        LIMIT 1`,
      [log.targetUserId, GovernanceLogAction.MemberRemoved],
    );
    return rows[0]?.slug ?? null;
  }

  /**
   * The community behind a report-less community ban.
   *
   * Wave 2's `community_ban_applied` audit row is deliberately report-less and
   * carries no community id of its own (see `handoff-B2`), so the only way back
   * to the room is the ban itself. Read through the shared `DataSource` with a
   * parameterized statement rather than by importing `CommunitiesModule`, for
   * exactly the reason `ReportSubjectResolverService` gives: the module graph
   * already has `CommunitiesModule -> ContentModerationModule <- this module`,
   * and reaching the other way would close a real cycle.
   *
   * Most recent ban wins, matching what the handoff recommends for a member
   * barred from more than one community. Returns `null` for any other action,
   * and for a ban that has since been deleted: an appeal with no community is
   * the state the column was in before TS-11 and is handled everywhere.
   */
  private async communitySlugForCommunityBan(
    log: ModAuditLog,
  ): Promise<string | null> {
    if (
      log.action !== COMMUNITY_BAN_AUDIT_ACTION ||
      !log.targetUserId ||
      !UUID_RE.test(log.targetUserId)
    ) {
      return null;
    }
    const rows = await this.dataSource.query<{ slug: string }[]>(
      `SELECT c.slug AS "slug"
         FROM community_bans b
         JOIN communities c ON c.id = b.community_id
        WHERE b.user_id = $1
        ORDER BY b.created_at DESC
        LIMIT 1`,
      [log.targetUserId],
    );
    return rows[0]?.slug ?? null;
  }

  // PATCH /mod/appeals/:id — uphold or overturn. Also writes an audit log
  // entry against the appeal's report, when it has one.
  async reviewAppeal(
    id: string,
    actorId: string,
    dto: ReviewAppealDto,
  ): Promise<AppealDTO> {
    const appeal = await this.appeals.findOne({ where: { id } });
    if (!appeal) {
      throw new NotFoundException('Appeal not found');
    }
    // SEC-31: an appeal is the appellant's own case against a decision about
    // them, so its appellant may not decide it. Same coded refusal as every
    // other report-about-you route.
    if (appeal.appellantId !== null && appeal.appellantId === actorId) {
      throw reportAboutActorRefusal();
    }
    // This first check is only a fast, friendly reject for an already-decided
    // appeal — the authoritative guard is the conditional `update` inside the
    // transaction below, which is what actually makes the decision atomic.
    if (appeal.status !== AppealStatus.Awaiting) {
      throw new ConflictException('Appeal has already been decided');
    }

    // Conflict-of-interest guard (COM-10): the moderator who made the ORIGINAL
    // decision being appealed may not also decide the appeal — that lets them
    // uphold their own call unchecked, which is exactly what an appeal process
    // exists to prevent. Blocks outright (409, same family as the
    // already-decided guard) rather than merely flagging: every other guard in
    // this method (the awaiting-status check, the conditional `update` race
    // guard) already blocks rather than warns, and a moderator who cannot
    // review their own case has no legitimate reason to see a "review anyway"
    // path. Silent when the appeal has no resolvable `actionId` (a cold
    // appeal) — there is no original decision to compare against.
    //
    // Read once here and reused: the overturn below reverts it, and the
    // post-commit ban-evasion emit reads its action. Audit rows are immutable,
    // so reading it outside the transaction loses nothing.
    const originalAction = appeal.actionId
      ? await this.auditLogs.findOne({ where: { id: appeal.actionId } })
      : null;
    if (originalAction?.actorId === actorId) {
      throw new ForbiddenException(
        'You made the original decision being appealed and cannot review this appeal.',
      );
    }

    const decidedStatus =
      dto.decision === 'uphold' ? AppealStatus.Upheld : AppealStatus.Overturned;
    const decision = dto.note ?? dto.decision;
    const decidedAtInstant = new Date();

    const saved = await this.dataSource.transaction(async (manager) => {
      // Re-check the status *inside* the transaction and flip it in one
      // conditional write: only a row still `Awaiting` is updated. Two
      // moderators deciding the same appeal concurrently race here, and exactly
      // one wins — the loser's `affected` is 0, so it throws before writing a
      // second (possibly contradictory) audit entry or running a restore
      // against an already-upheld decision.
      const updateResult = await manager.update(
        Appeal,
        { id, status: AppealStatus.Awaiting },
        // TS-11: `decided_at` is written in the SAME conditional update that
        // claims the decision, so the timestamp and the status can never
        // disagree. §05 promises a decision inside 7 days; before this column
        // there was no way to tell whether that had happened, so the promise
        // could be neither reported on nor missed visibly.
        { status: decidedStatus, decision, decidedAt: decidedAtInstant },
      );
      if (updateResult.affected !== 1) {
        throw new ConflictException('Appeal has already been decided');
      }

      // An overturned appeal that leaves the sanction in place is the same
      // class of bug as a sanction that never applied: a moderation decision
      // that does not take effect. Undo it as part of the same decision.
      if (dto.decision === 'overturn') {
        await this.revertOriginalAction(
          manager,
          appeal,
          actorId,
          originalAction,
        );
      }

      // ENG-480: the decision row names the appellant, and is written for a
      // report-less appeal too, so the admin member drawer shows how an
      // appeal against a drawer sanction or a community ban ended.
      if (appeal.reportId || appeal.appellantId) {
        await this.audit.writeAuditLog(
          appeal.reportId,
          actorId,
          dto.decision === 'uphold' ? 'appeal_upheld' : 'appeal_overturned',
          undefined,
          dto.note,
          undefined,
          manager,
          appeal.appellantId,
        );
      }

      // Reflect the committed decision on the in-memory entity for the
      // response, matching what the conditional `update` just persisted.
      appeal.status = decidedStatus;
      appeal.decision = decision;
      appeal.decidedAt = decidedAtInstant;
      return appeal;
    });

    // Tell the appellant the outcome. Skipped when the appeal has no
    // account-backed appellant, or when the reviewer is the appellant. No
    // actor — this is the platform's decision. Best-effort, post-commit. The FE
    // deep-links to the appeal-outcome page from the `appeal` source.
    if (saved.appellantId && saved.appellantId !== actorId) {
      try {
        await this.notifications.create(
          saved.appellantId,
          NotificationType.AppealResolved,
          { source: 'appeal', appealId: saved.id, outcome: saved.status },
        );
      } catch {
        // Intentionally ignored — the appeal decision already committed.
      }
    }

    // ENG-486. An overturned platform ban means the account is no longer
    // removed, so the ban-evasion signal recorded when the ban was ratified is
    // now false. Post-commit and best effort, like the `ACCOUNT_REMOVED` emit:
    // the listener deletes on its own and can never undo the overturn.
    if (
      dto.decision === 'overturn' &&
      originalAction?.action === 'ban' &&
      saved.appellantId
    ) {
      const reinstated: AccountReinstatedEvent = {
        userId: saved.appellantId,
        removalKind: RemovalKind.PlatformBan,
        communityId: null,
        reinstatedAt: decidedAtInstant,
      };
      this.eventEmitter.emit(ACCOUNT_REINSTATED, reinstated);
    }

    return this.toAppealRow(saved);
  }

  /**
   * Undoes the sanction an OVERTURNED appeal was filed against, branching on
   * the original audit row's action (`appeal.actionId`).
   *
   * Appeals are accepted for every `APPEALABLE_ACTIONS` code, but an overturn
   * used to call `restoreSuspensionForAppeal` and nothing else — which only
   * flips a `Suspended` account back to `Active` (BE-COM-08). So a member
   * whose post was hidden and who WON their appeal still had the post hidden,
   * and a restricted member who won still could not post until the timer
   * lapsed; admin saw "overturned" while nothing had changed for the member.
   * `ContentModerationService.revert` was written for exactly this and had
   * zero callers.
   *
   *  - `hide_content` / `remove_content` -> drop the `content_moderation` row
   *    for the report's subject, restoring the content to fully visible, and
   *    record a `content_restored` audit entry.
   *  - `restrict` -> clear `users.restricted` / `restrictedUntil` on the
   *    restricted member (the flags `NotRestrictedGuard` reads), and record a
   *    `restriction_lifted` entry. The member is the row's `targetUserId`
   *    (ENG-480), which reaches the author of a content report too, and falls
   *    back to the `member` report's subject for rows written before it.
   *    Deliberately does NOT touch `status`: a restriction never changed it
   *    (see `AccountEnforcementService.enforceAgainstUser`).
   *  - `community_member_removed` -> nothing is undone. See the comment at the
   *    branch: an overturn records that the removal was wrong, and the member
   *    can rejoin themselves, because the removal never barred the return.
   *  - `suspend` / `ban`, `warn`, or a cold appeal with no resolvable original
   *    action -> the pre-existing account-restore path, which is a silent
   *    no-op when the member is not actually suspended. A report-less
   *    `suspend` / `ban` / pending ban (the admin member drawer) restores the
   *    row's `targetUserId` instead, since there is no report to resolve.
   *
   * Runs inside `reviewAppeal`'s transaction, so the reversal, the appeal's
   * new status and the `appeal_overturned` audit row commit together.
   */
  private async revertOriginalAction(
    manager: EntityManager,
    appeal: Appeal,
    actorId: string,
    // The appealed audit row, read once by `reviewAppeal`. Null for a cold
    // appeal.
    originalAction: ModAuditLog | null,
  ): Promise<void> {
    const action = originalAction?.action ?? null;
    const report = appeal.reportId
      ? await manager.findOne(Report, { where: { id: appeal.reportId } })
      : null;

    if (report && (action === 'hide_content' || action === 'remove_content')) {
      await this.revertReportedTakedown(manager, report);
      await this.audit.writeAuditLog(
        appeal.reportId,
        actorId,
        'content_restored',
        undefined,
        undefined,
        undefined,
        manager,
        originalAction?.targetUserId ?? null,
      );
      return;
    }

    if (action === 'restrict') {
      // ENG-480: the row names the restricted member, the author of the
      // reported content included. A row written before that names nobody,
      // so fall back to the subject of a `member` report.
      const profile =
        !originalAction?.targetUserId && report
          ? await this.accountEnforcement.resolveReportedProfile(report)
          : null;
      const restrictedUserId =
        originalAction?.targetUserId ?? profile?.userId ?? null;
      if (restrictedUserId) {
        await manager.update(
          User,
          { id: restrictedUserId },
          { restricted: false, restrictedUntil: null },
        );
        await this.audit.writeAuditLog(
          appeal.reportId,
          actorId,
          'restriction_lifted',
          undefined,
          undefined,
          undefined,
          manager,
          restrictedUserId,
        );
      }
      return;
    }

    // PRD-28. A WON APPEAL AGAINST A COMMUNITY REMOVAL RECORDS THE OUTCOME AND
    // PUTS NOBODY BACK ON A ROSTER. The decision is deliberate: re-adding a
    // member is a write into a community's own roster, taken by the platform
    // over the heads of the people who run that room, and the removal already
    // left the door open, so the member can rejoin themselves the moment the
    // decision goes their way. Auto-adding would also have to re-create a
    // roster row with a role, a joined-at and any invite provenance the
    // original had, none of which the appeal knows. The overturn stands as the
    // record that the removal was wrong, which is what the member asked for
    // and what the community's moderators then act on.
    if (action === COMMUNITY_REMOVAL_AUDIT_ACTION) {
      return;
    }

    await this.accountEnforcement.restoreSuspensionForAppeal(
      manager,
      appeal.reportId,
    );

    // ENG-480. A report-less account sanction (the admin member drawer's
    // restrict, or a ban hold opened there) has no report for the call above
    // to resolve, so it restored nobody. The row names the member directly.
    // Limited to the account-lockout actions: a community ban also names its
    // member, and overturning it must not lift an unrelated platform
    // suspension.
    if (
      !appeal.reportId &&
      originalAction?.targetUserId &&
      (action === 'suspend' ||
        action === 'ban' ||
        action === BAN_PENDING_AUDIT_ACTION)
    ) {
      await this.accountEnforcement.restoreSuspendedUser(
        manager,
        originalAction.targetUserId,
      );
    }

    // TS-12. An overturned appeal has to close the door the pending hold left
    // open. Without this a member could win their appeal on Tuesday and still
    // be permanently banned on Wednesday, by a second moderator ratifying a
    // hold nobody had told about the overturn. Runs inside the same transaction
    // as the overturn, so the two commit together or not at all.
    if (appeal.appellantId) {
      await this.banRatification.withdrawPendingHold(
        manager,
        appeal.appellantId,
      );
    }
  }

  /**
   * Lifts the `content_moderation` row an overturned hide/remove wrote, keyed
   * as the report names its subject.
   *
   * One legacy shape needs more. A persona report filed by slug (before
   * `ReportsService` began requiring the persona uuid) wrote its takedown
   * under that slug, and migration `1824700000000-RekeyPersonaTakedownsToId`
   * then moved the row to the uuid of every persona holding the slug. So the
   * overturn lifts the slug key (in case the migration has not run yet) and
   * the uuid key of each persona whose slug equals it, the same mapping the
   * migration's `by_slug` step used. An uppercase-uuid report canonicalises
   * to its lowercase form, the shape `subprofiles.id` reads back as.
   */
  private async revertReportedTakedown(
    manager: EntityManager,
    report: Report,
  ): Promise<void> {
    await this.contentModeration.revert(
      manager,
      report.subjectType,
      report.subjectId,
    );
    const canonicalSubjectIds = await this.resolvePersonaTakedownSubjectIds(
      manager,
      report,
    );
    for (const subjectId of canonicalSubjectIds) {
      if (subjectId === report.subjectId) {
        continue;
      }
      await this.contentModeration.revert(
        manager,
        report.subjectType,
        subjectId,
      );
    }
  }

  /**
   * Resolves a persona report's `subjectId` to the persona id(s) its
   * `content_moderation` row should actually be keyed by. Shared by the apply
   * path (`actOnReport`, `bulkActOnReports`) and {@link revertReportedTakedown}
   * so a takedown and its reversal always agree on the key (ENG-446's fix,
   * extended to every legacy shape).
   *
   * A non-persona report resolves to itself, unchanged. A persona report
   * already keyed by a lowercase uuid resolves to itself too. An uppercase
   * uuid (filed before `ReportsService` began requiring a lowercase one)
   * lowercases to the form `subprofiles.id::text` reads back as. A slug
   * (filed before `ReportsService` began requiring the uuid at all) fans out
   * to every persona currently holding it, the same mapping migration
   * `1824700000000-RekeyPersonaTakedownsToId`'s `by_slug` step used: a slug
   * is unique per creator only, so more than one persona can share it, and
   * each gets its own row.
   */
  private async resolvePersonaTakedownSubjectIds(
    manager: EntityManager,
    report: Report,
  ): Promise<string[]> {
    if (report.subjectType !== ReportSubjectType.Subprofile) {
      return [report.subjectId];
    }
    if (UUID_RE.test(report.subjectId)) {
      return [report.subjectId.toLowerCase()];
    }
    const personasWithSlug = await manager.find(Subprofile, {
      where: { slug: report.subjectId },
      select: { id: true },
    });
    return personasWithSlug.map((persona) => persona.id);
  }

  /**
   * GET /mod/ratifications — the permanent bans waiting on a second moderator
   * (TS-12). Delegates to {@link BanRatificationService}.
   */
  listRatifications(
    status?: BanRatificationStatus,
  ): Promise<BanRatificationDTO[]> {
    return this.banRatification.list(status);
  }

  /**
   * PATCH /mod/ratifications/:id — confirm or refuse another moderator's
   * permanent ban. Delegates to {@link BanRatificationService}, which enforces
   * that the ratifier is not the moderator who asked (including when that
   * moderator is an admin).
   */
  decideRatification(
    id: string,
    actorId: string,
    actorRole: string,
    dto: RatifyBanDto,
  ): Promise<BanRatificationDTO> {
    return this.banRatification.decide(id, actorId, actorRole, dto);
  }

  // PATCH /mod/users/:userId/suspension — lift a suspension or ban. Delegates
  // to `AccountEnforcementService`.
  liftSuspension(
    userId: string,
    actorId: string,
    dto: LiftSuspensionDto,
  ): Promise<{ userId: string; status: UserStatus }> {
    return this.accountEnforcement.liftSuspension(userId, actorId, dto);
  }

  /**
   * PATCH /mod/reports/:id/assignment — claim or release a report (COM-5).
   *
   * Assignment is a claim, not a free-for-all: it used to write
   * `assignedModeratorId = assign ? actorId : null` unconditionally, so any
   * moderator could silently take over or drop a report another moderator was
   * already working (BE-COM-32). Now:
   *
   *   - claiming a report someone else holds is a 409 (Admins may take over),
   *   - releasing a report is only allowed for its current holder (Admins may
   *     release anyone's),
   *   - re-claiming a report you already hold stays an idempotent no-op 200.
   *
   * The write is a conditional `UPDATE ... WHERE assigned_moderator_id IS [NOT]
   * DISTINCT FROM :expected` (the same race-safe claim shape
   * `triageJoinRequest` uses), so two moderators clicking "claim" at the same
   * instant cannot both win: the loser's update affects no row and gets the
   * 409 rather than quietly overwriting the winner.
   *
   * Still no audit-log row: claiming/releasing is workflow bookkeeping, not a
   * moderation decision — the immutable trail stays reserved for actions that
   * change a report's outcome.
   */
  async setAssignment(
    id: string,
    actorId: string,
    actorRole: string,
    assign: boolean,
  ): Promise<ModReportDTO> {
    const report = await this.findReportOrThrow(id);
    // SEC-31: claiming a report about yourself puts it in your own "Assigned
    // to me" view and keeps colleagues off it, so it is refused like opening it.
    await this.assertReportNotAboutActor(report, actorId);
    const currentAssignee = report.assignedModeratorId;
    // `actorRole` is a JWT claim, typed `string` on `CurrentUserData` — the
    // widening says so, rather than implying the two are the same enum.
    const isAdmin = actorRole === (UserRole.Admin as string);

    if (assign) {
      if (currentAssignee === actorId) {
        return this.toRow(report);
      }
      if (currentAssignee !== null && !isAdmin) {
        throw new ConflictException(
          'That report is already assigned to another moderator.',
        );
      }
    } else {
      if (currentAssignee === null) {
        return this.toRow(report);
      }
      if (currentAssignee !== actorId && !isAdmin) {
        throw new ForbiddenException(
          'Only the assigned moderator can release that report.',
        );
      }
    }

    const result = await this.reports
      .createQueryBuilder()
      .update(Report)
      .set({
        assignedModeratorId: assign ? actorId : null,
        assignedAt: assign ? new Date() : null,
      })
      .where('id = :id', { id })
      // `IS NOT DISTINCT FROM` rather than `=`: the expected value is NULL on
      // an unclaimed report, and `NULL = NULL` is NULL, not true.
      .andWhere('assigned_moderator_id IS NOT DISTINCT FROM :expected', {
        expected: currentAssignee,
      })
      .execute();

    if (!result.affected) {
      throw new ConflictException(
        'That report’s assignment changed while you were acting on it. Reload and try again.',
      );
    }

    return this.toRow(await this.findReportOrThrow(id));
  }

  // --- internals ---

  private applyTabFilter(
    qb: SelectQueryBuilder<Report>,
    tab?: ModReportsTab,
  ): void {
    if (tab === 'open') {
      qb.andWhere('r.status IN (:...openStatuses)', {
        openStatuses: [ReportStatus.Open, ReportStatus.Escalated],
      });
    } else if (tab === 'resolved') {
      qb.andWhere('r.status = :resolvedStatus', {
        resolvedStatus: ReportStatus.Resolved,
      });
    } else if (tab === 'appeals') {
      qb.andWhere(
        `EXISTS (SELECT 1 FROM "appeals" a WHERE a.report_id = r.id AND a.status = :appealStatus)`,
        { appealStatus: AppealStatus.Awaiting },
      );
    }
    // No `tab` → no status filter at all, matching "don't require status"
    // (C4): the frontend never sends one on first load.
  }

  /**
   * Narrows the queue to one community, by slug (TS-14).
   *
   * `reports` carries no community foreign key, so attribution is the
   * `(subjectType, subjectId)` pair — the exact rules
   * `admin-communities/community-report-scope.ts` documents, reused here rather
   * than re-invented:
   *
   *  - a `community` report: `subjectId` IS the slug.
   *  - a `post` or `reply` report: `subjectId` is a content id, resolved
   *    through `community_posts` / `community_post_replies`.
   *  - an `event` report: `subjectId` is the gathering's slug, and a gathering
   *    hosted inside a community carries `community_id`.
   *  - an `event_photo` report (TS-13): `subjectId` is the photo's own uuid,
   *    and the community is the one that hosts the gathering whose album it
   *    is in. This arm exists so the queue's community filter agrees with the
   *    community-mod carve-out (`communityIdForReportSubject`): a photo report
   *    a community's moderators may now act on has to be findable under that
   *    community here too, or staff triaging one room would be looking at a
   *    strictly smaller pile than the room's own moderators.
   *  - `member`, `message` and `venue` reports have no community and are
   *    excluded rather than guessed at, matching that file exactly. So is a
   *    photo from a gathering that belongs to no community.
   *
   * The slug resolves inside the statement, so an unknown slug makes every
   * content arm compare against NULL (never true) while the `community`-subject
   * arm still matches: a report filed against a community that has since been
   * deleted is still a report about that slug.
   *
   * The uuid columns are compared as `::text` against the `varchar`
   * `subject_id` so a slug or a public-form `unlinked:<uuid>` id (see
   * `reports/unlinked-subject.ts`) sitting in that column can never make
   * Postgres throw "invalid input syntax for type uuid":
   * the same hazard `UUID_RE` guards on the entity side.
   */
  private applyCommunityFilter(
    qb: SelectQueryBuilder<Report>,
    communitySlug: string,
  ): void {
    qb.andWhere(
      `(
        (r.subjectType = :communitySubjectType AND r.subjectId = :communitySlug)
        OR (r.subjectType = :postSubjectType AND EXISTS (
              SELECT 1 FROM community_posts cp
              WHERE cp.id::text = r.subject_id
                AND cp.community_id = (SELECT co.id FROM communities co WHERE co.slug = :communitySlug)))
        OR (r.subjectType = :replySubjectType AND EXISTS (
              SELECT 1 FROM community_post_replies cpr
              JOIN community_posts cpp ON cpp.id = cpr.post_id
              WHERE cpr.id::text = r.subject_id
                AND cpp.community_id = (SELECT co.id FROM communities co WHERE co.slug = :communitySlug)))
        OR (r.subjectType = :eventSubjectType AND EXISTS (
              SELECT 1 FROM events ev
              WHERE ev.slug = r.subject_id
                AND ev.community_id = (SELECT co.id FROM communities co WHERE co.slug = :communitySlug)))
        OR (r.subjectType = :eventPhotoSubjectType AND EXISTS (
              SELECT 1 FROM event_photos ephoto
              JOIN events ephoto_event ON ephoto_event.id = ephoto.event_id
              WHERE ephoto.id::text = r.subject_id
                AND ephoto_event.community_id = (SELECT co.id FROM communities co WHERE co.slug = :communitySlug)))
      )`,
      {
        communitySubjectType: ReportSubjectType.Community,
        postSubjectType: ReportSubjectType.Post,
        replySubjectType: ReportSubjectType.Reply,
        eventSubjectType: ReportSubjectType.Event,
        eventPhotoSubjectType: ReportSubjectType.EventPhoto,
        communitySlug,
      },
    );
  }

  /**
   * TS-06: narrows the queue to reports that are part of a SURGE — several
   * different people reporting the same subject.
   *
   * A pile-on is the highest-volume event the queue will ever see and the one
   * where the right action is most often against the reporters, and the flat
   * list showed it as thirty unrelated complaints with thirty SLA clocks. This
   * filter is the moderator asking "show me only the piles".
   *
   * The predicate is a grouped semi-join on `(subject_type, subject_id)` over
   * every UNRESOLVED report, with the same two thresholds
   * `CommunityAutoFreezeService.isReportPileUp` uses (see the constants at the
   * top of this file). Distinct people are counted as
   * `COUNT(DISTINCT reporter_id)`, the same count
   * `CommunityAutoFreezeService.distinctOpenReporterCount` takes: a signed-out
   * report has no reporter to tell apart, so it counts toward the volume
   * threshold alone. One person filing signed out from
   * several networks therefore cannot pass as a crowd.
   */
  private applySurgeFilter(qb: SelectQueryBuilder<Report>): void {
    qb.andWhere(
      `(r.subject_type, r.subject_id) IN (
        SELECT sibling.subject_type, sibling.subject_id
        FROM reports sibling
        WHERE sibling.status IN (:...surgeOpenStatuses)
        GROUP BY sibling.subject_type, sibling.subject_id
        HAVING COUNT(*) >= :surgeMinOpen
          AND COUNT(DISTINCT sibling.reporter_id) >= :surgeMinReporters
      )`,
      {
        surgeOpenStatuses: [ReportStatus.Open, ReportStatus.Escalated],
        surgeMinOpen: SURGE_MIN_OPEN_REPORTS,
        surgeMinReporters: SURGE_MIN_DISTINCT_REPORTERS,
      },
    );
  }

  /**
   * TS-06: the piles behind the rows on one page.
   *
   * Grouped over EVERY unresolved report about the page's subjects, never over
   * the page itself: the whole point is that twenty-nine of the thirty reports
   * are somewhere the moderator cannot see. One statement for the page, so
   * this costs a single extra query whatever the page size.
   *
   * A pair with exactly one open report gets no cluster at all: its own row
   * already says everything a cluster would, and a queue where every row wears
   * a "1 report" badge teaches a moderator to stop reading badges.
   *
   * `subject_type` and `subject_id` are matched with two separate `ANY(...)`
   * lists rather than a tuple list, so both stay index-friendly. That is
   * slightly wider than the page (it admits a same-id-different-type pair that
   * cannot actually happen, since every subject id is a uuid or a slug from
   * one domain), so the result is narrowed back to the page's real pairs in
   * TypeScript before anything is returned.
   */
  private async clustersFor(reports: Report[]): Promise<ModReportClusterDTO[]> {
    if (!reports.length) return [];

    const subjectTypes = [
      ...new Set(reports.map((report) => report.subjectType)),
    ];
    const subjectIds = [...new Set(reports.map((report) => report.subjectId))];
    const pageKeys = new Set(
      reports.map((report) => `${report.subjectType}\u0000${report.subjectId}`),
    );

    // `CLUSTER_ID_CAP` is a module constant, never client input, so it is
    // spliced into the array slice rather than bound (Postgres will not take a
    // parameter as a subscript bound here).
    const rows = await this.dataSource.query<ClusterAggregateRow[]>(
      `SELECT subject_type AS "subjectType",
              subject_id AS "subjectId",
              COUNT(*)::int AS "openCount",
              COUNT(DISTINCT reporter_id)::int AS "distinctReporterCount",
              COUNT(*) FILTER (WHERE sla_due_at < now())::int AS "overdueCount",
              MIN(CASE severity::text
                    WHEN 'emergency' THEN 0
                    WHEN 'high' THEN 1
                    WHEN 'medium' THEN 2
                    ELSE 3
                  END)::int AS "severityRank",
              MIN(created_at) AS "firstReportedAt",
              MAX(created_at) AS "lastReportedAt",
              (array_agg(id::text ORDER BY created_at ASC, id ASC))[1:${CLUSTER_ID_CAP}] AS "reportIds"
         FROM reports
        WHERE subject_type = ANY($1::reports_subject_type_enum[])
          AND subject_id = ANY($2::varchar[])
          AND status = ANY($3::reports_status_enum[])
        GROUP BY subject_type, subject_id
       HAVING COUNT(*) > 1`,
      [subjectTypes, subjectIds, [ReportStatus.Open, ReportStatus.Escalated]],
    );

    return rows
      .filter((row) => pageKeys.has(`${row.subjectType}\u0000${row.subjectId}`))
      .map((row) => ({
        subjectType: row.subjectType,
        subjectId: row.subjectId,
        openCount: row.openCount,
        distinctReporterCount: row.distinctReporterCount,
        overdueCount: row.overdueCount,
        highestSeverity: SEVERITY_RANK[row.severityRank] ?? ReportSeverity.Low,
        firstReportedAt: new Date(row.firstReportedAt).toISOString(),
        lastReportedAt: new Date(row.lastReportedAt).toISOString(),
        isSurge:
          row.openCount >= SURGE_MIN_OPEN_REPORTS &&
          row.distinctReporterCount >= SURGE_MIN_DISTINCT_REPORTERS,
        reportIds: row.reportIds ?? [],
      }))
      .sort(
        (left, right) =>
          right.distinctReporterCount - left.distinctReporterCount ||
          right.openCount - left.openCount,
      );
  }

  private async computeCounts(): Promise<ModCounts> {
    const [open, resolved, appeals] = await Promise.all([
      this.reports.count({
        where: { status: In([ReportStatus.Open, ReportStatus.Escalated]) },
      }),
      this.reports.count({ where: { status: ReportStatus.Resolved } }),
      this.appeals.count({ where: { status: AppealStatus.Awaiting } }),
    ]);
    return { open, resolved, appeals };
  }

  // `hasFullReportVisibility` defaults to `true` for every caller EXCEPT
  // `actOnReport`'s community-mod carve-out (see `assertCanActOnReport`):
  // `list`/`getById`/`setAssignment` all sit behind the class-level platform
  // `@Roles(Moderator, Admin)` guard, so they never need to pass `false`.
  // When it is `false`, the reporter/reported blocks are replaced with the
  // same withheld shapes the anonymous-reporter case already uses (mirrors
  // `ModReporterDTO`'s `{ anonymous: true }` arm) instead of the fully
  // resolved name, real-name-bearing profile, and platform-wide prior-report
  // counts `describeReporter`/`describeReported` would otherwise return —
  // and the assigned-moderator id/name are withheld the same way.
  private async toRow(
    report: Report,
    withDetail = false,
    hasFullReportVisibility = true,
  ): Promise<ModReportDTO> {
    const [
      reporter,
      reported,
      assignedModeratorName,
      resolutionActorName,
      communitySlug,
    ] = await Promise.all([
      hasFullReportVisibility
        ? this.describeReporter(report)
        : Promise.resolve<ModReporterDTO>({ anonymous: true }),
      hasFullReportVisibility
        ? this.describeReported(report)
        : Promise.resolve<ModReportedDTO>({
            id: report.subjectId,
            handle: report.subjectId,
            priorReports: 0,
          }),
      hasFullReportVisibility && report.assignedModeratorId
        ? this.audit.nameForUserId(report.assignedModeratorId)
        : undefined,
      report.resolvedAt
        ? this.audit.nameForUserId(report.resolutionActorId)
        : undefined,
      // TS-14: which community this report came from. A community mod acting
      // through the carve-out already knows which community they moderate, and
      // the redacted response withholds everything else about the report, so
      // this is resolved only for the full-visibility path.
      hasFullReportVisibility
        ? this.communitySlugForReport(report)
        : Promise.resolve(null),
    ]);
    const detail =
      withDetail && hasFullReportVisibility
        ? await this.buildDetail(report, reporter, reported)
        : undefined;
    const resolution = resolutionActorName
      ? toResolutionDTO(report, resolutionActorName)
      : undefined;
    return toModReportDTO(
      report,
      reporter,
      reported,
      detail,
      assignedModeratorName,
      resolution,
      hasFullReportVisibility,
      communitySlug,
    );
  }

  /**
   * The slug of the community ONE report came from, or `null`.
   *
   * A `community`-subject report needs no lookup at all (`toModReportDTO`
   * short-circuits on `subjectId`, which is already the slug). Everything else
   * goes through the shared subject resolver and then one id -> slug lookup,
   * which is what `toRows` does in bulk for a whole page.
   */
  private async communitySlugForReport(report: Report): Promise<string | null> {
    if (report.subjectType === ReportSubjectType.Community) return null;
    const { communityId } = await this.subjectResolver.resolve(report);
    if (!communityId) return null;
    return this.communityMembership.slugById(communityId);
  }

  /**
   * Batched equivalent of `toRow` for a whole page — same output, in the same
   * order, but a bounded number of queries instead of ~3-4 per report.
   *
   * All reporter names resolve in one `In([...])` lookup, all reported members
   * in one more, and every subject's prior-report count in a single
   * `GROUP BY subjectId` — so a page costs three queries regardless of size,
   * where `rows.map(toRow)` cost three or four per row. `list()` never asks for
   * the `detail` block (only `GET /mod/reports/:id` does, via single `toRow`),
   * so none is built here.
   */
  private async toRows(reports: Report[]): Promise<ModReportDTO[]> {
    if (!reports.length) return [];

    // Only real reporters need a name — anonymous and erased reporters stay
    // hidden and never enter the lookup (anonymization is unchanged).
    const reporterUserIds = reports
      .filter((report) => !report.anonymous && report.reporterId)
      .map((report) => report.reporterId as string);

    // Assigned-moderator names (COM-5) and resolution-actor names (COM-7)
    // share one batched lookup — both resolve through the exact same
    // "moderator id -> display name" rule.
    const moderatorIds = [
      ...reports
        .filter((report) => report.assignedModeratorId)
        .map((report) => report.assignedModeratorId as string),
      ...reports
        .filter((report) => report.resolvedAt && report.resolutionActorId)
        .map((report) => report.resolutionActorId as string),
    ];

    const [
      reporterNames,
      reportedProfiles,
      priorReportCounts,
      moderatorNames,
      reporterCredibility,
      communitySlugs,
      reportedIdentityDisplayNames,
    ] = await Promise.all([
      this.audit.namesForUserIds(reporterUserIds),
      this.resolveReportedProfiles(reports),
      this.priorReportCountsBySubject(reports),
      this.audit.namesForUserIds(moderatorIds),
      this.reporterCredibilityByReporterId(reports),
      this.communitySlugsByReportId(reports),
      this.reportedIdentityDisplayNames(reports),
    ]);

    return reports.map((report) => {
      const reporter = this.buildReporter(
        report,
        reporterNames,
        reporterCredibility,
      );
      const reported = this.buildReported(
        report,
        reportedProfiles,
        priorReportCounts,
        reportedIdentityDisplayNames,
      );
      const assignedModeratorName = report.assignedModeratorId
        ? this.audit.resolveActorName(
            report.assignedModeratorId,
            moderatorNames,
          )
        : undefined;
      const resolution = report.resolvedAt
        ? toResolutionDTO(
            report,
            this.audit.resolveActorName(
              report.resolutionActorId,
              moderatorNames,
            ),
          )
        : undefined;
      return toModReportDTO(
        report,
        reporter,
        reported,
        undefined,
        assignedModeratorName,
        resolution,
        true,
        communitySlugs.get(report.id) ?? null,
      );
    });
  }

  /**
   * TS-14: the community every report on a page came from, keyed by report id.
   *
   * Community context is the triage signal a moderator most wants and the queue
   * had none of: `ModReportDTO.community` was populated only when the subject
   * was literally a community, so a post, reply or gathering report — most of
   * the queue — showed nothing. Two queries for a whole page: the shared
   * subject resolver batches the content lookups, then one `refsByIds` turns
   * the community ids into the slugs the rows display.
   *
   * A `member` or `message` report resolves to `null` here, deliberately. That
   * is the same line `admin-communities/community-report-scope.ts` draws: a DM
   * belongs to no community, and a member belongs to many, so naming one would
   * be a guess dressed as a fact.
   */
  private async communitySlugsByReportId(
    reports: Report[],
  ): Promise<Map<string, string>> {
    const slugsByReportId = new Map<string, string>();

    // A `community`-subject report already carries its slug as `subjectId`;
    // `toModReportDTO` reads it straight off the row, so it needs no lookup.
    const resolvable = reports.filter(
      (report) => report.subjectType !== ReportSubjectType.Community,
    );
    if (!resolvable.length) return slugsByReportId;

    const resolutions = await this.subjectResolver.resolveMany(resolvable);
    const communityIds = [
      ...new Set(
        [...resolutions.values()]
          .map((resolution) => resolution.communityId)
          .filter((communityId): communityId is string => communityId != null),
      ),
    ];
    if (!communityIds.length) return slugsByReportId;

    const refs = await this.communityMembership.refsByIds(communityIds);
    for (const [reportId, resolution] of resolutions) {
      if (!resolution.communityId) continue;
      const ref = refs.get(resolution.communityId);
      if (ref) slugsByReportId.set(reportId, ref.slug);
    }
    return slugsByReportId;
  }

  // Sync twin of `describeReporter` fed from a pre-resolved name map — the
  // anonymization arms are identical: anonymous and erased reporters stay
  // `{ anonymous: true }` and are never named.
  private buildReporter(
    report: Report,
    reporterNames: Map<string, string>,
    reporterCredibility: Map<
      string,
      { priorReports: number; priorDismissed: number }
    >,
  ): ModReporterDTO {
    if (report.anonymous) return { anonymous: true };
    if (!report.reporterId) return { anonymous: true };
    const aggregate = reporterCredibility.get(report.reporterId) ?? {
      priorReports: 0,
      priorDismissed: 0,
    };
    // Subtract the current report from its own totals when it is itself
    // already resolved (mirrors `buildReported`'s subtract-self trick) — an
    // open/escalated current report never entered the aggregate to begin
    // with, so there is nothing to subtract for it.
    const isSelfResolved = Boolean(report.resolvedAt);
    const priorReports = Math.max(
      0,
      aggregate.priorReports - (isSelfResolved ? 1 : 0),
    );
    const priorDismissed = Math.max(
      0,
      aggregate.priorDismissed -
        (isSelfResolved && report.resolutionAction === 'dismiss' ? 1 : 0),
    );
    return {
      anonymous: false,
      id: report.reporterId,
      name: reporterNames.get(report.reporterId) ?? 'Member',
      priorReports,
      priorDismissed,
    };
  }

  // Sync twin of `describeReported` fed from pre-resolved profile and count
  // maps. `priorReports` is the total reports for the subject minus this one,
  // exactly as `count({ subjectId, id: Not(report.id) })` computed it per-row.
  private buildReported(
    report: Report,
    reportedProfiles: Map<string, Profile | null>,
    priorReportCounts: Map<string, number>,
    reportedIdentityDisplayNames: Map<string, string>,
  ): ModReportedDTO {
    const priorReports = (priorReportCounts.get(report.subjectId) ?? 1) - 1;
    const profile = reportedProfiles.get(report.subjectId);
    if (profile) {
      return { id: profile.userId, handle: profile.slug, priorReports };
    }
    // An entry holding `null` is a reported message whose sender erased their
    // account (see `addReportedMessageSenders`).
    if (profile === null) {
      return {
        id: report.subjectId,
        handle: ModerationService.FORMER_MEMBER_HANDLE,
        priorReports,
      };
    }
    // Task 21 review M3: an `identity` report's business display name, so the
    // queue reads "Cafe Lisboa" in place of the mailbox identity's raw uuid.
    const identityDisplayName = reportedIdentityDisplayNames.get(
      report.subjectId,
    );
    if (identityDisplayName) {
      return {
        id: report.subjectId,
        handle: identityDisplayName,
        priorReports,
      };
    }
    return { id: report.subjectId, handle: report.subjectId, priorReports };
  }

  /**
   * Task 21 review M3: every reported `identity` subject's business display
   * name on the page, keyed by `subjectId`, so the queue shows "Cafe Lisboa"
   * in place of the mailbox identity's raw uuid. No entry, and the raw
   * `subjectId` shows through in `buildReported`, for a subject id that fails
   * the uuid guard or names a deleted identity.
   */
  private async reportedIdentityDisplayNames(
    reports: Report[],
  ): Promise<Map<string, string>> {
    const identityIds = [
      ...new Set(
        reports
          .filter(
            (report) =>
              report.subjectType === ReportSubjectType.Identity &&
              UUID_RE.test(report.subjectId),
          )
          .map((report) => report.subjectId),
      ),
    ];
    if (!identityIds.length) return new Map();

    const descriptions = await this.identities.describeIdentities(identityIds);
    const displayNames = new Map<string, string>();
    for (const [identityId, description] of descriptions) {
      displayNames.set(identityId, description.displayName);
    }
    return displayNames;
  }

  /**
   * Batched `resolveReportedProfile` over a page — keyed by `subjectId`.
   *
   * Member subjects are addressed by slug or (for uuid-looking ids) by userId,
   * exactly as the single resolver's `[{ slug }, { userId }]` where-array. One
   * `find` covers the whole page; non-member subjects have no entry and fall
   * back to the raw `subjectId` in `buildReported`, matching the single path.
   */
  private async resolveReportedProfiles(
    reports: Report[],
  ): Promise<Map<string, Profile | null>> {
    const bySubjectId = new Map<string, Profile | null>();
    // A `message` report names its SENDER, so the drawer's "reported" person
    // is a member rather than the message's raw uuid.
    await this.addReportedMessageSenders(reports, bySubjectId);
    // PRD-356: a `conversation` (group) report names the GROUP, so the
    // drawer's "reported" person is its current owner rather than the
    // conversation's raw uuid.
    await this.addReportedConversationOwners(reports, bySubjectId);

    const memberReports = reports.filter(
      (report) => report.subjectType === ReportSubjectType.Member,
    );
    if (!memberReports.length) return bySubjectId;

    const subjectSlugs = [
      ...new Set(memberReports.map((report) => report.subjectId)),
    ];
    const subjectUserIds = [
      ...new Set(
        memberReports
          .map((report) => report.subjectId)
          .filter((subjectId) => UUID_RE.test(subjectId)),
      ),
    ];

    const where: FindOptionsWhere<Profile>[] = [{ slug: In(subjectSlugs) }];
    if (subjectUserIds.length) where.push({ userId: In(subjectUserIds) });
    const profiles = await this.profiles.find({ where });

    const profilesBySlug = new Map<string, Profile>();
    const profilesByUserId = new Map<string, Profile>();
    for (const profile of profiles) {
      profilesBySlug.set(profile.slug, profile);
      profilesByUserId.set(profile.userId, profile);
    }

    for (const report of memberReports) {
      const match =
        profilesBySlug.get(report.subjectId) ??
        (UUID_RE.test(report.subjectId)
          ? profilesByUserId.get(report.subjectId)
          : undefined);
      if (match) bySubjectId.set(report.subjectId, match);
    }
    return bySubjectId;
  }

  /**
   * The sender of every reported message on the page, keyed by `subjectId`:
   * their profile, or `null` when the message still exists but its sender has
   * erased their account (`messages.sender_id` is NULLed). A message that no
   * longer exists, or a sender with no profile row, gets no entry and falls
   * back to the raw `subjectId` like any other unresolved subject. Two batched
   * reads for the whole page, tombstones included (`withDeleted`): a harasser
   * unsending the message must not also unname themselves in the queue.
   */
  private async addReportedMessageSenders(
    reports: Report[],
    bySubjectId: Map<string, Profile | null>,
  ): Promise<void> {
    const messageIds = [
      ...new Set(
        reports
          .filter(
            (report) =>
              report.subjectType === ReportSubjectType.Message &&
              UUID_RE.test(report.subjectId),
          )
          .map((report) => report.subjectId),
      ),
    ];
    if (!messageIds.length) return;

    const senderRows = await this.dataSource.getRepository(Message).find({
      where: { id: In(messageIds) },
      withDeleted: true,
      select: { id: true, senderId: true },
    });
    const senderIds = [
      ...new Set(
        senderRows
          .map((row) => row.senderId)
          .filter((senderId): senderId is string => Boolean(senderId)),
      ),
    ];
    const senderProfiles = senderIds.length
      ? await this.profiles.find({ where: { userId: In(senderIds) } })
      : [];
    const profileByUserId = new Map(
      senderProfiles.map((profile) => [profile.userId, profile]),
    );
    for (const row of senderRows) {
      if (!row.senderId) {
        bySubjectId.set(row.id, null);
        continue;
      }
      const senderProfile = profileByUserId.get(row.senderId);
      if (senderProfile) bySubjectId.set(row.id, senderProfile);
    }
  }

  /**
   * The current owner of every reported GROUP conversation on the page
   * (PRD-356), keyed by `subjectId` (the conversation id): the seated owner
   * participant (`role = owner`, still active), falling back to
   * `conversations.created_by` when nobody currently holds the seat (the
   * owner left or was removed and ownership has not transferred). No entry,
   * and the raw `subjectId` shows through in `buildReported`, when neither
   * resolves to a profile — mirrors `addReportedMessageSenders`. Two batched
   * reads for the whole page.
   */
  private async addReportedConversationOwners(
    reports: Report[],
    bySubjectId: Map<string, Profile | null>,
  ): Promise<void> {
    const conversationIds = [
      ...new Set(
        reports
          .filter(
            (report) =>
              report.subjectType === ReportSubjectType.Conversation &&
              UUID_RE.test(report.subjectId),
          )
          .map((report) => report.subjectId),
      ),
    ];
    if (!conversationIds.length) return;

    const ownerRows = await this.dataSource
      .getRepository(ConversationParticipant)
      .find({
        where: {
          conversationId: In(conversationIds),
          role: ConversationRole.Owner,
          leftAt: IsNull(),
        },
        select: { conversationId: true, userId: true },
      });
    const ownerIdByConversationId = new Map(
      ownerRows.map((row) => [row.conversationId, row.userId]),
    );

    const unresolvedConversationIds = conversationIds.filter(
      (conversationId) => !ownerIdByConversationId.has(conversationId),
    );
    const fallbackConversations = unresolvedConversationIds.length
      ? await this.dataSource.getRepository(Conversation).find({
          where: { id: In(unresolvedConversationIds) },
          select: { id: true, createdBy: true },
        })
      : [];
    for (const conversation of fallbackConversations) {
      if (conversation.createdBy) {
        ownerIdByConversationId.set(conversation.id, conversation.createdBy);
      }
    }

    const ownerUserIds = [...new Set(ownerIdByConversationId.values())];
    const ownerProfiles = ownerUserIds.length
      ? await this.profiles.find({ where: { userId: In(ownerUserIds) } })
      : [];
    const profileByUserId = new Map(
      ownerProfiles.map((profile) => [profile.userId, profile]),
    );

    for (const [conversationId, ownerId] of ownerIdByConversationId) {
      const ownerProfile = profileByUserId.get(ownerId);
      if (ownerProfile) bySubjectId.set(conversationId, ownerProfile);
    }
  }

  /**
   * Total reports per `subjectId` across the page, in a single `GROUP BY`.
   *
   * `buildReported` subtracts one (the report itself) to reproduce the per-row
   * `count({ subjectId, id: Not(report.id) })`.
   */
  private async priorReportCountsBySubject(
    reports: Report[],
  ): Promise<Map<string, number>> {
    const totalsBySubject = new Map<string, number>();

    const subjectIds = [...new Set(reports.map((report) => report.subjectId))];
    if (!subjectIds.length) return totalsBySubject;

    const rows = await this.reports
      .createQueryBuilder('r')
      .select('r.subjectId', 'subjectId')
      .addSelect('COUNT(*)', 'total')
      .where('r.subjectId IN (:...subjectIds)', { subjectIds })
      .groupBy('r.subjectId')
      .getRawMany<{ subjectId: string; total: string }>();

    for (const row of rows) {
      totalsBySubject.set(row.subjectId, Number(row.total));
    }
    return totalsBySubject;
  }

  /**
   * ADM-22: batched twin of `priorReportCountsBySubject`, but `GROUP BY
   * reporterId` over each reporter's PAST RESOLVED reports across the page —
   * an open/escalated report has no verdict yet, so it carries no
   * credibility signal either way. `total` is every resolved report the
   * reporter has filed; `dismissed` is the subset that resolved to
   * `dismiss` (the unfounded outcome). Deliberately a raw count pair rather
   * than a derived score/tier a moderator can't audit.
   *
   * `buildReporter` subtracts the current report from both counts when the
   * current report is itself already resolved, mirroring
   * `priorReportCountsBySubject`/`buildReported`'s subtract-self trick.
   */
  private async reporterCredibilityByReporterId(
    reports: Report[],
  ): Promise<Map<string, { priorReports: number; priorDismissed: number }>> {
    const credibilityByReporterId = new Map<
      string,
      { priorReports: number; priorDismissed: number }
    >();

    const reporterIds = [
      ...new Set(
        reports
          .filter((report) => !report.anonymous && report.reporterId)
          .map((report) => report.reporterId as string),
      ),
    ];
    if (!reporterIds.length) return credibilityByReporterId;

    const rows = await this.reports
      .createQueryBuilder('r')
      .select('r.reporterId', 'reporterId')
      .addSelect('COUNT(*)', 'total')
      .addSelect(
        `COUNT(*) FILTER (WHERE r.resolutionAction = 'dismiss')`,
        'dismissed',
      )
      .where('r.reporterId IN (:...reporterIds)', { reporterIds })
      .andWhere('r.resolvedAt IS NOT NULL')
      .groupBy('r.reporterId')
      .getRawMany<{ reporterId: string; total: string; dismissed: string }>();

    for (const row of rows) {
      credibilityByReporterId.set(row.reporterId, {
        priorReports: Number(row.total),
        priorDismissed: Number(row.dismissed),
      });
    }
    return credibilityByReporterId;
  }

  private async describeReporter(report: Report): Promise<ModReporterDTO> {
    if (report.anonymous) return { anonymous: true };
    // An erased reporter (`reporter_id` NULLed by the erasure sweep) becomes
    // indistinguishable from an anonymous one — which is exactly right: the
    // report stands, the person behind it is no longer identifiable. Reusing
    // the existing `{ anonymous: true }` arm keeps `ModReporterDTO.id`
    // honestly non-nullable instead of inventing a placeholder id.
    if (!report.reporterId) return { anonymous: true };
    // ADM-22: reporter credibility, counted over this reporter's PAST
    // RESOLVED reports only (excluding the current one) — an open report has
    // no verdict yet. `priorDismissed` is filtered by `resolutionAction`
    // alone since that column is only ever set on a resolved report.
    const [name, priorReports, priorDismissed] = await Promise.all([
      this.audit.nameForUserId(report.reporterId),
      this.reports.count({
        where: {
          reporterId: report.reporterId,
          id: Not(report.id),
          resolvedAt: Not(IsNull()),
        },
      }),
      this.reports.count({
        where: {
          reporterId: report.reporterId,
          id: Not(report.id),
          resolutionAction: 'dismiss',
        },
      }),
    ]);
    return {
      anonymous: false,
      id: report.reporterId,
      name,
      priorReports,
      priorDismissed,
    };
  }

  // `subjectId` is a slug/uuid for `member` reports (per `reports.api.ts`'s
  // doc comment); for every other subject type there is no author to resolve
  // without pulling in the posts/messaging/venues modules, which is out of
  // this fix's scope (touches only `src/reports` + `src/moderation`) — those
  // rows fall back to the raw `subjectId` as both `id` and `handle`.
  private async describeReported(report: Report): Promise<ModReportedDTO> {
    const priorReports = await this.reports.count({
      where: { subjectId: report.subjectId, id: Not(report.id) },
    });

    // Shared with the enforcement path so the person shown in the drawer and
    // the person a `suspend` actually lands on can never diverge.
    const profile =
      await this.accountEnforcement.resolveReportedProfile(report);
    if (profile) {
      return { id: profile.userId, handle: profile.slug, priorReports };
    }

    // A `message` report: the drawer names the message's sender through the
    // same batched lookup the queue uses, so the two can never disagree.
    // Read-only; the enforcement path still resolves its own target.
    if (report.subjectType === ReportSubjectType.Message) {
      const senders = await this.resolveReportedProfiles([report]);
      if (senders.has(report.subjectId)) {
        return this.buildReported(
          report,
          senders,
          new Map([[report.subjectId, priorReports + 1]]),
          // Never an `identity` subject on this path (the guard above
          // restricts it to `message`), so no display-name lookup is needed.
          new Map(),
        );
      }
    }

    return { id: report.subjectId, handle: report.subjectId, priorReports };
  }

  private async buildDetail(
    report: Report,
    reporter: ModReporterDTO,
    reported: ModReportedDTO,
  ): Promise<ModReportDetail> {
    // Listing-report enrichment (item #13): a `listing`-subject report is keyed
    // by the listing's slug, so pull the live listing to surface its pasted
    // ownership/claim evidence, and expose a `listing_dispute`'s free-text
    // reason as its own field (over and above the shared `excerpt`).
    const listingEnrichment = await this.buildListingEnrichment(report);

    // What was actually reported, resolved from the subject itself. The drawer
    // used to show only the reporter's own free text under "excerpt", so a
    // moderator judging a post read the complaint about it and never the post.
    // Degrades to the reporter's text when the subject has no readable body
    // (a member, a venue), which is what it always showed.
    const subject = await this.subjectResolver.resolve(report);
    const contentAuthorHandle = subject.authorUserId
      ? await this.handleForUserId(subject.authorUserId)
      : null;
    // Business mailboxes, design section 9: a message sent as a business,
    // persona or company names that identity beside the human sender, whom
    // `contentAuthor` and the `reported` person keep naming.
    const sentAsIdentity =
      report.subjectType === ReportSubjectType.Message &&
      subject.senderIdentityId
        ? (
            await loadSentAsIdentities(this.identities, [
              {
                senderId: subject.authorUserId,
                senderIdentityId: subject.senderIdentityId,
              },
            ])
          ).get(subject.senderIdentityId)
        : undefined;

    return {
      contentAuthor: contentAuthorHandle ?? reported.handle,
      excerpt: subject.excerpt ?? report.detail ?? '',
      ...(report.anonymous
        ? { redactionNote: 'Reporter identity withheld.' }
        : {}),
      // Deliberately empty. For a message report the conversation around it is
      // opened only through `GET /mod/reports/:id/conversation-context`, which
      // writes an audit row per opening (PRD-360); loading it here would read
      // a private conversation every time a drawer renders, with no trail.
      thread: [],
      conversationContextAvailable:
        report.subjectType === ReportSubjectType.Message &&
        Boolean(subject.conversationId),
      people: [
        {
          role: 'reporter',
          name: reporter.anonymous ? 'Anonymous' : reporter.name,
          meta: report.createdAt.toISOString(),
        },
        {
          role: 'reported',
          name: reported.handle,
          handle: reported.handle,
          meta: `${reported.priorReports} prior report(s)`,
        },
        ...(sentAsIdentity
          ? [
              {
                role: SENT_AS_PERSON_ROLE,
                name: sentAsIdentity.displayName ?? 'Deleted identity',
                ...(sentAsIdentity.handle
                  ? { handle: sentAsIdentity.handle }
                  : {}),
                meta: sentAsIdentity.kind
                  ? `${sentAsIdentity.kind} identity`
                  : 'identity no longer exists',
              },
            ]
          : []),
      ],
      ...(sentAsIdentity ? { sentAsIdentity } : {}),
      ...listingEnrichment,
      // Surface the evidence array (P0.9) so a moderator sees client-attached
      // evidence AND the server snapshot (message/housing) on the drawer,
      // with a message attachment's storage key left on the server
      // (`evidenceForReportDrawer`).
      ...(report.evidence && report.evidence.length
        ? { evidence: evidenceForReportDrawer(report.evidence) }
        : {}),
    };
  }

  /**
   * A member's public handle (their profile slug), for the drawer's
   * "content author" line. `null` for an id with no profile row, so the caller
   * falls back to what it showed before rather than printing a bare uuid.
   */
  private async handleForUserId(userId: string): Promise<string | null> {
    const profile = await this.profiles.findOne({
      where: { userId },
      select: { slug: true },
    });
    return profile?.slug ?? null;
  }

  /** The `disputeReason` + `listingEvidence` + `contactEmail` fields for a
   * `listing`-subject report (item #13), or an empty object for every other
   * subject type. The evidence is read from the live listing row (keyed by the
   * report's `subjectId` slug); it degrades to omitted if the listing no longer
   * exists. `contactEmail` is the off-account contact the disputer left
   * (`DisputeListingDto.contactEmail`), persisted on the report row and surfaced
   * moderator-only so a reviewer can reach a disputer with no account. */
  private async buildListingEnrichment(
    report: Report,
  ): Promise<
    Pick<ModReportDetail, 'disputeReason' | 'listingEvidence' | 'contactEmail'>
  > {
    if (report.subjectType !== ReportSubjectType.Listing) return {};

    const listing = await this.listings.findOne({
      where: { slug: report.subjectId },
      select: { evidence: true },
    });

    const disputeReason =
      report.reasonCode === 'listing_dispute' && report.detail
        ? report.detail
        : undefined;
    const listingEvidence = listing?.evidence ? listing.evidence : undefined;
    // Read straight off the report row — `findReportOrThrow` loads the full
    // entity (no column `select`), so `contactEmail` is already present.
    // When the disputer filed ANONYMOUSLY, this off-account email is an
    // identifying detail: the detail view already stamps "Reporter identity
    // withheld." for an anonymous report, so surfacing their contact email
    // alongside it would contradict that promise and deanonymize a reporter who
    // trusted "anonymous" to mean fully shielded. Suppress it for an anonymous
    // report; a NON-anonymous dispute still exposes it so a moderator can reach a
    // disputer with no account.
    const contactEmail =
      !report.anonymous && report.contactEmail
        ? report.contactEmail
        : undefined;

    return {
      ...(disputeReason ? { disputeReason } : {}),
      ...(listingEvidence ? { listingEvidence } : {}),
      ...(contactEmail ? { contactEmail } : {}),
    };
  }

  private async toAppealRow(
    appeal: Appeal,
    now: Date = new Date(),
  ): Promise<AppealDTO> {
    const [appellant, original] = await Promise.all([
      this.describeAppellant(appeal),
      this.describeOriginalAction(appeal),
    ]);
    return toAppealDTO(appeal, appellant, original, now);
  }

  /**
   * Batched equivalent of `toAppealRow` for a whole page — same output, same
   * order, in a bounded number of queries instead of ~3 per appeal.
   *
   * Appellant profiles resolve in one `In([...])` lookup, the appealed audit
   * rows in one more, and every one of those rows' actor names in a single
   * `namesForUserIds` — so a page is three queries regardless of size.
   */
  private async toAppealRows(
    appeals: Appeal[],
    // Passed in rather than read per row so every appeal on a page is judged
    // overdue against the SAME instant. Reading `new Date()` inside the map
    // would let a slow page straddle a due date.
    now: Date = new Date(),
  ): Promise<AppealDTO[]> {
    if (!appeals.length) return [];

    const appellantUserIds = appeals
      .filter((appeal) => appeal.appellantId)
      .map((appeal) => appeal.appellantId as string);
    const actionIds = appeals
      .filter((appeal) => appeal.actionId)
      .map((appeal) => appeal.actionId as string);

    const [appellantProfiles, actionLogs] = await Promise.all([
      this.profilesByUserIds(appellantUserIds),
      this.auditLogsByIds(actionIds),
    ]);

    const actorIds = [...actionLogs.values()]
      .map((log) => log.actorId)
      .filter((actorId): actorId is string => actorId !== null);
    const actorNames = await this.audit.namesForUserIds(actorIds);

    return appeals.map((appeal) => {
      const appellant = this.buildAppellant(appeal, appellantProfiles);
      const original = this.buildOriginalAction(appeal, actionLogs, actorNames);
      return toAppealDTO(appeal, appellant, original, now);
    });
  }

  // Sync twin of `describeAppellant` fed from a pre-resolved profile map.
  private buildAppellant(
    appeal: Appeal,
    appellantProfiles: Map<string, Profile>,
  ): AppealAppellant {
    if (!appeal.appellantId) return { handle: 'member' };
    const profile = appellantProfiles.get(appeal.appellantId);
    if (!profile) return { handle: 'member' };
    return {
      handle: profile.slug,
      ...(profile.pronouns ? { pronoun: profile.pronouns } : {}),
    };
  }

  // Sync twin of `describeOriginalAction` fed from pre-resolved audit-log and
  // name maps — an erased actor (`actorId === null`) still names as
  // 'Deleted member' via `resolveActorName`.
  private buildOriginalAction(
    appeal: Appeal,
    actionLogs: Map<string, ModAuditLog>,
    actorNames: Map<string, string>,
  ): AppealOriginal {
    const log = appeal.actionId ? actionLogs.get(appeal.actionId) : undefined;
    if (!log) {
      return {
        action: 'unknown',
        by: 'Unknown',
        when: appeal.createdAt.toISOString(),
        reason: '',
      };
    }
    return {
      action: log.action,
      by: this.audit.resolveActorName(log.actorId, actorNames),
      when: log.createdAt.toISOString(),
      reason: log.reasonCode ?? log.note ?? '',
    };
  }

  // Batched sibling of the appellant lookup in `describeAppellant`: userId ->
  // full `Profile` (kept over `MemberLookup` because the appellant DTO needs
  // `pronouns`, which `MemberRef` does not carry).
  private async profilesByUserIds(
    userIds: string[],
  ): Promise<Map<string, Profile>> {
    const byUserId = new Map<string, Profile>();
    const uniqueUserIds = [...new Set(userIds)];
    if (!uniqueUserIds.length) return byUserId;

    const profiles = await this.profiles.find({
      where: { userId: In(uniqueUserIds) },
    });
    for (const profile of profiles) byUserId.set(profile.userId, profile);
    return byUserId;
  }

  // Batched sibling of the audit-log lookup in `describeOriginalAction`:
  // id -> `ModAuditLog`, in one `In([...])`.
  private async auditLogsByIds(
    ids: string[],
  ): Promise<Map<string, ModAuditLog>> {
    const byId = new Map<string, ModAuditLog>();
    const uniqueIds = [...new Set(ids)];
    if (!uniqueIds.length) return byId;

    const logs = await this.auditLogs.find({ where: { id: In(uniqueIds) } });
    for (const log of logs) byId.set(log.id, log);
    return byId;
  }

  private async describeAppellant(appeal: Appeal): Promise<AppealAppellant> {
    if (!appeal.appellantId) return { handle: 'member' };
    const profile = await this.profiles.findOne({
      where: { userId: appeal.appellantId },
    });
    if (!profile) return { handle: 'member' };
    return {
      handle: profile.slug,
      ...(profile.pronouns ? { pronoun: profile.pronouns } : {}),
    };
  }

  private async describeOriginalAction(
    appeal: Appeal,
  ): Promise<AppealOriginal> {
    const log = appeal.actionId
      ? await this.auditLogs.findOne({ where: { id: appeal.actionId } })
      : null;
    if (!log) {
      return {
        action: 'unknown',
        by: 'Unknown',
        when: appeal.createdAt.toISOString(),
        reason: '',
      };
    }
    return {
      action: log.action,
      by: await this.audit.nameForUserId(log.actorId),
      when: log.createdAt.toISOString(),
      reason: log.reasonCode ?? log.note ?? '',
    };
  }

  private async findReportOrThrow(id: string): Promise<Report> {
    const report = await this.reports.findOne({ where: { id } });
    if (!report) {
      throw new NotFoundException('Report not found');
    }
    return report;
  }
}
