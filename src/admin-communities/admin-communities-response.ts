import { MemberRef } from '../common/member-ref';
import {
  CommunityGovernanceLogDetailsDTO,
  toCommunityGovernanceLogDetails,
} from '../communities/community-governance-history-response';
import {
  CommunityGovernanceLog,
  GovernanceLogAction,
} from '../communities/entities/community-governance-log.entity';
import {
  AccessTier,
  Community,
  CommunityKind,
  CommunityType,
} from '../communities/entities/community.entity';
import { RosterRole } from '../communities/entities/community-member.entity';
import { ReportSeverity } from '../reports/entities/report.entity';

export type BadgeTone = 'plum' | 'coral' | 'jade' | 'violet' | 'amber';
export type Visibility = 'private' | 'public' | 'network';
export type ActivityLabel =
  'Quiet' | 'Growing' | 'Steady' | 'Active' | 'High' | 'Busy';

/**
 * Everything the health math needs about one community, already aggregated by
 * the service. Kept as a plain value object so the scoring below stays pure and
 * directly unit-testable without a database.
 */
export interface CommunityAggregates {
  memberCount: number;
  activeThisWeek: number;
  postsThisWeek: number;
  /** Eight weekly buckets of posts + replies, oldest first. */
  weeklyActivity: number[];
  totalReportCount: number;
  openReportCount: number;
  overdueOpenReportCount: number;
  /** Open reports weighted by severity — see SEVERITY_WEIGHT. */
  severityWeightedOpenLoad: number;
  /** Days since the community was created. Used to give a brand-new
   *  community a grace period before its health score can flag it or sort
   *  it as struggling — see NEW_COMMUNITY_GRACE_PERIOD_DAYS. */
  communityAgeInDays: number;
}

export interface HealthBreakdown {
  memberActivity: number;
  reportResolution: number;
  /**
   * Always null. There is no sentiment data anywhere in the platform yet; the
   * signal is kept in the shape so the admin UI can say "not measured yet"
   * rather than silently presenting a three-signal score as a four-signal one.
   */
  memberSentiment: number | null;
  safetyLoad: number;
}

export interface AdminCommunityCardDTO {
  slug: string;
  kind: CommunityKind;
  name: string;
  initials: string;
  tone: BadgeTone;
  tag: string;
  memberCount: number;
  activityLabel: ActivityLabel;
  activePercentage: number;
  openReportCount: number;
  healthScore: number;
  healthBreakdown: HealthBreakdown;
  activitySparkline: number[];
  needsSupport: boolean;
}

/**
 * The full `listCommunities()` payload: the cards, plus whether either scan
 * behind them (`MAX_LISTED_COMMUNITIES` communities, `MAX_SCANNED_REPORTS`
 * reports) hit its cap. Mirrors `AdminTrustNetworkService`'s `truncated` flag
 * on `TrustNetworkDTO` — before this, a capped scan here was surfaced only in
 * a server log line, so the admin dashboard had no way to know it wasn't
 * looking at the whole platform.
 */
export interface AdminCommunityListDTO {
  items: AdminCommunityCardDTO[];
  truncated: boolean;
}

/** One space (subcommunity) listed under a top-level community's admin
 *  detail. `memberCount` is that space's own roster count, loaded through
 *  the same grouped-count query the parent's own `memberCount` uses. */
export interface AdminCommunitySpaceDTO {
  slug: string;
  name: string;
  accessTier: AccessTier;
  memberCount: number;
}

/**
 * The staff seat a row of the moderator list holds, named after its roster
 * role: the founder is `owner`, a co-owner is `co_owner`, a promoted
 * moderator is `mod`. Only `mod` rows can be removed from the list.
 */
export type AdminCommunityModeratorRole = 'owner' | 'co_owner' | 'mod';

/**
 * The moderator-list label for a staff roster role. Only staff rows (owner,
 * co-owner, mod) reach this: a plain member is not moderation staff and has no
 * label, so passing one is a caller bug and throws.
 */
export function adminModeratorRoleFor(
  rosterRole: RosterRole,
): AdminCommunityModeratorRole {
  switch (rosterRole) {
    case RosterRole.Owner:
      return 'owner';
    case RosterRole.CoOwner:
      return 'co_owner';
    case RosterRole.Mod:
      return 'mod';
    case RosterRole.Member:
      throw new Error(
        'adminModeratorRoleFor was given a plain member, which is not moderation staff and has no moderator-list label',
      );
  }
}

export interface AdminCommunityModeratorDTO {
  /** The moderator's user id — the roster identity add/remove act on. */
  userId: string;
  slug: string;
  name: string;
  initials: string;
  avatarUrl: string | null;
  role: AdminCommunityModeratorRole;
  joinedAt: string;
}

/**
 * One open report about this community, as the admin panel's scoped queue
 * reads it.
 *
 * `detail` is the REPORTER'S OWN FREE TEXT (`Report.detail`) and is therefore
 * present only for a caller whose account tier is platform Moderator or Admin.
 * Since OPS-03 this controller is also reachable with the additive
 * `communities` staff grant, which the registry promises reaches no private
 * report content: a report narrative names people, places and what happened to
 * them, and is routinely self-identifying even with the reporter's name
 * stripped. A grant holder still gets every row, its severity, its reason code
 * and whether it is overdue, which is what the queue is for. The field is
 * OMITTED rather than nulled so "withheld from you" stays distinguishable from
 * "the reporter wrote nothing", matching how `toModReportDTO` withholds
 * `detail` from the community-mod carve-out in `moderation-response.ts`.
 */
export interface AdminCommunityQueueItemDTO {
  id: string;
  severity: ReportSeverity;
  reasonCode: string;
  detail?: string | null;
  status: string;
  overdue: boolean;
  createdAt: string;
}

export interface AdminCommunityDetailDTO extends AdminCommunityCardDTO {
  description: string;
  foundedAt: string;
  visibility: Visibility;
  /** Whether joining requires a vouch from a current member of this
   *  community. Enforced in two places: `CommunitiesService.join` withholds
   *  the instant join and routes the applicant to the request queue, and
   *  `triageJoinRequest` refuses an approve until that vouch exists. */
  requiresSecondVouch: boolean;
  /** Whether the community auto-freezes when open reports pile up. Arms
   *  `CommunityAutoFreezeService`, which freezes on an emergency report
   *  (doxxing/outing) or a report pile-up and stamps `frozenAt` +
   *  `frozenReason`. */
  autoFreezeOnReports: boolean;
  /** Whether this is the one community the Communities Discover page's hero
   *  card currently shows — a platform-wide singleton, see the entity. */
  isFeatured: boolean;
  /** True while the community is currently frozen (auto-frozen pending report
   *  review, or admin-frozen). An admin can also lift it via the admin-only
   *  freeze/unfreeze endpoints, in addition to staff lifting it from the
   *  community's own mod panel. */
  frozen: boolean;
  /** True once an admin (or the owner, via the member-facing endpoint) has
   *  archived the community. Reversible via the admin-only unarchive
   *  endpoint (COM-18) — archiving is no longer a one-way door. */
  archived: boolean;
  resolvedPercentage: number;
  moderators: AdminCommunityModeratorDTO[];
  scopedQueue: AdminCommunityQueueItemDTO[];
  /** True when `MAX_SCANNED_REPORTS` capped the report scan this detail's
   *  aggregates and `scopedQueue` were built from — some of this community's
   *  reports may not be reflected. See `AdminCommunityListDTO.truncated`. */
  truncated: boolean;
  /** Whether this community accepts spaces under it. Always false on a
   *  space itself, which cannot host spaces of its own. Set through
   *  `PATCH /admin/communities/:slug`. */
  allowsSubcommunities: boolean;
  /** The space's parent, present only when this detail belongs to a space
   *  (`Community.parentId` set); null for a top-level community. */
  parent: { slug: string; name: string } | null;
  /** Every space open under this community, oldest first. Always empty on a
   *  space, which cannot host spaces of its own. */
  subcommunities: AdminCommunitySpaceDTO[];
}

const SEVERITY_WEIGHT: Record<ReportSeverity, number> = {
  [ReportSeverity.Emergency]: 8,
  [ReportSeverity.High]: 4,
  [ReportSeverity.Medium]: 2,
  [ReportSeverity.Low]: 1,
};

/** Weighted open-report load per member, scaled so ~1 weighted point per 5
 *  members reads as fully strained. */
const SAFETY_LOAD_SCALE = 500;
/** Each overdue open report costs this many points on top of its severity. */
const OVERDUE_PENALTY = 6;

const BADGE_TONES: BadgeTone[] = ['plum', 'coral', 'jade', 'violet', 'amber'];

export function severityWeight(severity: ReportSeverity): number {
  return SEVERITY_WEIGHT[severity] ?? 1;
}

function clampToPercentage(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

export function computeHealthBreakdown(
  aggregates: CommunityAggregates,
): HealthBreakdown {
  const memberActivity =
    aggregates.memberCount > 0
      ? clampToPercentage(
          (100 * aggregates.activeThisWeek) / aggregates.memberCount,
        )
      : 0;

  // No reports at all is a healthy state, not missing data.
  const reportResolution =
    aggregates.totalReportCount > 0
      ? clampToPercentage(
          (100 * (aggregates.totalReportCount - aggregates.openReportCount)) /
            aggregates.totalReportCount,
        )
      : 100;

  const loadPerMember =
    aggregates.memberCount > 0
      ? aggregates.severityWeightedOpenLoad / aggregates.memberCount
      : aggregates.severityWeightedOpenLoad;
  const safetyLoad = clampToPercentage(
    100 -
      loadPerMember * SAFETY_LOAD_SCALE -
      aggregates.overdueOpenReportCount * OVERDUE_PENALTY,
  );

  return {
    memberActivity,
    reportResolution,
    memberSentiment: null,
    safetyLoad,
  };
}

/** Mean of the signals that actually have data. A null signal is skipped
 *  entirely rather than counted as zero. */
export function computeHealthScore(breakdown: HealthBreakdown): number {
  const measuredSignals = [
    breakdown.memberActivity,
    breakdown.reportResolution,
    breakdown.memberSentiment,
    breakdown.safetyLoad,
  ].filter((signal): signal is number => signal !== null);

  if (measuredSignals.length === 0) return 0;
  const total = measuredSignals.reduce((sum, signal) => sum + signal, 0);
  return Math.round(total / measuredSignals.length);
}

export function activityLabelFor(
  aggregates: CommunityAggregates,
): ActivityLabel {
  if (aggregates.postsThisWeek === 0) return 'Quiet';
  const participation =
    aggregates.memberCount > 0
      ? aggregates.activeThisWeek / aggregates.memberCount
      : 0;
  if (aggregates.postsThisWeek >= 80 && participation >= 0.5) return 'High';
  if (aggregates.postsThisWeek >= 80) return 'Busy';
  if (aggregates.postsThisWeek >= 30) return 'Active';
  if (aggregates.postsThisWeek >= 10) return 'Steady';
  return 'Growing';
}

export function initialsFor(name: string): string {
  const words = name
    .split(/\s+/)
    .map((word) => word.replace(/[^\p{L}\p{N}]/gu, ''))
    .filter((word) => word.length > 0);
  if (words.length === 0) return '··';
  const firstWord = words[0] ?? '';
  if (words.length === 1) return firstWord.slice(0, 2).toUpperCase();
  const secondWord = words[1] ?? '';
  return ((firstWord[0] ?? '') + (secondWord[0] ?? '')).toUpperCase();
}

/** Deterministic tone from the slug, so a community keeps the same colour
 *  across requests without storing one. */
export function toneFor(slug: string): BadgeTone {
  let hash = 0;
  for (
    let characterIndex = 0;
    characterIndex < slug.length;
    characterIndex += 1
  ) {
    hash = (hash * 31 + slug.charCodeAt(characterIndex)) % 1_000_003;
  }
  // invariant: `hash % BADGE_TONES.length` is always a valid index of the
  // non-empty BADGE_TONES constant.
  return BADGE_TONES[hash % BADGE_TONES.length]!;
}

const VISIBILITY_BY_ACCESS_TIER: Record<AccessTier, Visibility> = {
  [AccessTier.Public]: 'public',
  [AccessTier.Request]: 'network',
  [AccessTier.Invite]: 'network',
  [AccessTier.Private]: 'private',
};

const TYPE_LABEL: Record<CommunityType, string> = {
  [CommunityType.Social]: 'Social',
  [CommunityType.Arts]: 'Arts',
  [CommunityType.Activism]: 'Activism',
  [CommunityType.Support]: 'Support',
  [CommunityType.Sports]: 'Sports',
  [CommunityType.Professional]: 'Professional',
};

// Exported so tests can reference the real thresholds instead of
// re-hardcoding magic numbers that could silently drift out of sync.
export const SUPPORT_HEALTH_THRESHOLD = 78;
export const SUPPORT_OPEN_REPORT_THRESHOLD = 5;

/**
 * A community younger than this has not had time to accumulate the
 * membership and activity data the health formula depends on: with one
 * member and no posts, `memberActivity` is 0 by construction (nobody has had
 * a chance to be "active this week" yet), which alone drags a brand-new,
 * perfectly calm community below SUPPORT_HEALTH_THRESHOLD on day one. Two
 * weeks is roughly the time a community needs to pick up enough members and
 * posts for the memberActivity and safetyLoad ratios to reflect something
 * real rather than a single early data point.
 *
 * This grace period ONLY suppresses the low-health-score trigger. It never
 * suppresses the open-report trigger below — a community with a real, open
 * incident is an emergency on day one just as much as on day one thousand.
 */
export const NEW_COMMUNITY_GRACE_PERIOD_DAYS = 14;

function hasReportEmergency(aggregates: CommunityAggregates): boolean {
  return aggregates.openReportCount >= SUPPORT_OPEN_REPORT_THRESHOLD;
}

function isEstablishedCommunity(aggregates: CommunityAggregates): boolean {
  return aggregates.communityAgeInDays >= NEW_COMMUNITY_GRACE_PERIOD_DAYS;
}

export function toAdminCommunityCard(
  community: Community,
  aggregates: CommunityAggregates,
): AdminCommunityCardDTO {
  const healthBreakdown = computeHealthBreakdown(aggregates);
  const healthScore = computeHealthScore(healthBreakdown);
  const activePercentage = healthBreakdown.memberActivity;

  // A low health score only means something once a community has had time
  // to accumulate real activity (see NEW_COMMUNITY_GRACE_PERIOD_DAYS). An
  // open-report emergency is real regardless of age, so it always flags.
  const needsSupport =
    hasReportEmergency(aggregates) ||
    (isEstablishedCommunity(aggregates) &&
      healthScore < SUPPORT_HEALTH_THRESHOLD);

  return {
    slug: community.slug,
    kind: community.kind,
    name: community.name,
    initials: initialsFor(community.name),
    tone: toneFor(community.slug),
    tag: `${TYPE_LABEL[community.type]} · ${community.accessTier}`,
    memberCount: aggregates.memberCount,
    activityLabel: activityLabelFor(aggregates),
    activePercentage,
    openReportCount: aggregates.openReportCount,
    healthScore,
    healthBreakdown,
    activitySparkline: aggregates.weeklyActivity,
    needsSupport,
  };
}

export function toAdminCommunityDetail(
  community: Community,
  aggregates: CommunityAggregates,
  moderators: AdminCommunityModeratorDTO[],
  scopedQueue: AdminCommunityQueueItemDTO[],
  truncated: boolean,
  parent: { slug: string; name: string } | null,
  subcommunities: AdminCommunitySpaceDTO[],
): AdminCommunityDetailDTO {
  const communityCard = toAdminCommunityCard(community, aggregates);
  const resolvedPercentage = communityCard.healthBreakdown.reportResolution;

  return {
    ...communityCard,
    description: community.purpose,
    foundedAt: community.createdAt.toISOString(),
    visibility: VISIBILITY_BY_ACCESS_TIER[community.accessTier],
    requiresSecondVouch: community.requiresSecondVouch,
    autoFreezeOnReports: community.autoFreezeOnReports,
    isFeatured: community.isFeatured,
    frozen: community.frozenAt != null,
    archived: community.archivedAt != null,
    resolvedPercentage,
    moderators,
    scopedQueue,
    truncated,
    allowsSubcommunities: community.allowsSubcommunities,
    parent,
    subcommunities,
  };
}

export function toAdminModerator(
  userId: string,
  memberRef: MemberRef,
  role: AdminCommunityModeratorRole,
  joinedAt: Date,
): AdminCommunityModeratorDTO {
  return {
    userId,
    slug: memberRef.slug,
    name: `${memberRef.firstName} ${memberRef.lastName}`.trim(),
    initials: initialsFor(`${memberRef.firstName} ${memberRef.lastName}`),
    avatarUrl: memberRef.avatarUrl,
    role,
    joinedAt: joinedAt.toISOString(),
  };
}

/**
 * One row of `GET /admin/communities/:slug/governance-log` — a single
 * governance action taken against this community's roster or lifecycle.
 *
 * `actor`/`target` are compact `MemberRef`-derived display shapes, never the
 * raw user rows, and are `null` for a system-driven action (auto-freeze,
 * owner-erasure auto-promotion) or once the person has erased their account
 * (the FK is `ON DELETE SET NULL` precisely so the entry outlives them).
 *
 * `metadata` is the raw jsonb and is present only for a platform Moderator or
 * Admin. See `toAdminGovernanceLogEntry` for what a `communities` grant holder
 * gets instead, and why.
 */
export interface AdminGovernanceLogEntryDTO {
  id: string;
  action: GovernanceLogAction;
  actor: AdminGovernanceLogMemberDTO | null;
  target: AdminGovernanceLogMemberDTO | null;
  /** Free-form context for the action (`{ fromRole, toRole }`, a settings
   *  diff, `{ adminOverride: true }`). Written only by
   *  `CommunityGovernanceLogService.log()` call sites, never by a client.
   *  Platform Moderator/Admin only. */
  metadata?: Record<string, unknown> | null;
  /** The allowlisted read of the same row, served INSTEAD of `metadata` to a
   *  caller who reached this endpoint on the `communities` staff grant. Exactly
   *  the shape this community's own owner/co-owners/moderators already read on
   *  `GET /communities/:slug/governance-log`. */
  details?: CommunityGovernanceLogDetailsDTO;
  createdAt: string;
}

export interface AdminGovernanceLogMemberDTO {
  slug: string;
  name: string;
  initials: string;
  avatarUrl: string | null;
}

export function toAdminGovernanceLogMember(
  memberRef: MemberRef | undefined,
): AdminGovernanceLogMemberDTO | null {
  if (!memberRef) return null;
  const name = `${memberRef.firstName} ${memberRef.lastName}`.trim();
  return {
    slug: memberRef.slug,
    name,
    initials: initialsFor(name),
    avatarUrl: memberRef.avatarUrl,
  };
}

/**
 * `isPlatformStaffReader` is the caller's ACCOUNT TIER, not their access to
 * the endpoint: since OPS-03 this route also opens on the additive
 * `communities` grant, and `metadata` is an unbounded jsonb. On a
 * `member_banned` entry it carries `{ bannedAt, bannedByUserId, banReason,
 * banExpiresAt }` beside a fully named `target` — a member sanction and the
 * moderator's own note about it, both of which the registry reserves for
 * Moderator/Admin. Worse, the community's OWN moderators read that entry
 * through `CommunityGovernanceLogDetailsDTO`, so passing the raw column
 * through here let a delegated grant holder see more about a ban than the
 * people who issued it.
 *
 * So a non-staff-tier caller gets `details`: the same hand-picked allowlist
 * that member-facing route serves, reused rather than re-implemented so the
 * two can never drift. It keeps the ban note and the role diff, drops every
 * raw uuid, and (like the member-facing route) empties out on a platform
 * override entry, including the `settings_changed` diff the grant holder's own
 * PATCH writes — an admin-override row's contents stay with platform staff,
 * and the entry itself is still listed with its action, actor and timestamp.
 */
export function toAdminGovernanceLogEntry(
  entry: CommunityGovernanceLog,
  memberRefs: Map<string, MemberRef>,
  isPlatformStaffReader: boolean,
): AdminGovernanceLogEntryDTO {
  return {
    id: entry.id,
    action: entry.action,
    actor: toAdminGovernanceLogMember(
      entry.actorUserId ? memberRefs.get(entry.actorUserId) : undefined,
    ),
    target: toAdminGovernanceLogMember(
      entry.targetUserId ? memberRefs.get(entry.targetUserId) : undefined,
    ),
    ...(isPlatformStaffReader
      ? { metadata: entry.metadata }
      : { details: toCommunityGovernanceLogDetails(entry.metadata) }),
    createdAt: entry.createdAt.toISOString(),
  };
}
