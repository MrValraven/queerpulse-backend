import { UserRole, UserStatus } from '../users/entities/user.entity';
import { StaffRoleId } from '../users/staff-roles.registry';
import { maskEmailAddress } from './admin-identity-response';

export type BadgeTone = 'plum' | 'coral' | 'jade' | 'violet' | 'amber';
export type ModerationState = 'under_review' | 'frozen' | 'limited';
/** A member's seat in one community on the admin member detail. `co_owner`
 *  is a staff seat of its own (`RosterRole.CoOwner`), so it gets its own
 *  label. */
export type AdminMemberCommunityRole = 'owner' | 'co_owner' | 'mod' | 'member';

const BADGE_TONES: BadgeTone[] = ['plum', 'coral', 'jade', 'violet', 'amber'];

export function initialsFor(firstName: string, lastName: string): string {
  const firstInitial = firstName.trim()[0] ?? '';
  const lastInitial = lastName.trim()[0] ?? '';
  return `${firstInitial}${lastInitial}`.toUpperCase();
}

/** Deterministic tone from the seed (typically the member's slug), so a
 *  member keeps the same colour across requests without storing one. */
export function toneFor(seed: string): BadgeTone {
  let hash = 0;
  for (
    let characterIndex = 0;
    characterIndex < seed.length;
    characterIndex += 1
  ) {
    hash = (hash * 31 + seed.charCodeAt(characterIndex)) >>> 0;
  }
  // invariant: `hash % BADGE_TONES.length` is always a valid index of the
  // non-empty BADGE_TONES constant.
  return BADGE_TONES[hash % BADGE_TONES.length]!;
}

/** A frozen (auto-frozen) account always reads as frozen, regardless of the
 *  suspended flag. Suspended-but-not-frozen reads as limited. Anything else
 *  with open reports is under review; the caller only invokes this when at
 *  least one of the three inputs is non-default. */
export function moderationStateFor(input: {
  suspended: boolean;
  frozen: boolean;
  openReportCount: number;
}): ModerationState {
  if (input.frozen) return 'frozen';
  if (input.suspended) return 'limited';
  return 'under_review';
}

export interface VouchAvatarDTO {
  initials: string;
  tone: BadgeTone;
  slug: string;
  avatarUrl: string | null;
}

/** Which way a vouch runs relative to the center (this member): `inbound` =
 *  they vouched FOR the member, `outbound` = the member vouched FOR them,
 *  `mutual` = both. */
export type VouchDirection = 'inbound' | 'outbound' | 'mutual';

/** A node in the detail-view trust graph, tagged with its direction so the
 *  drawer preview can show who trusts the member AND who the member vouches
 *  for, told apart visually. */
export interface VouchGraphNodeDTO extends VouchAvatarDTO {
  direction: VouchDirection;
}

export interface AdminMemberCardDTO {
  id: string;
  slug: string;
  name: string;
  initials: string;
  tone: BadgeTone;
  pronouns: string | null;
  verified: boolean;
  /** The member's platform role (`member` / `moderator` / `admin`), so the
   *  admin roster can show and manage it without a second fetch. */
  role: UserRole;
  /** Open and escalated reports about the member. SEC-31: null on the
   *  viewer's own row, where the count is withheld (as `getMember` does). */
  openReportCount: number | null;
  joinedAt: string;
  tagline: string | null;
  communities: string[];
  avatarUrl: string | null;
  vouchCount: number;
  vouchedBy: VouchAvatarDTO[];
  /** Additive functional grants (`STAFF_ROLES`) this member holds, e.g.
   *  `['magazine_editor']` — orthogonal to `role`, so the roster can show a
   *  badge without a second fetch. Empty for members holding none. */
  staffRoles: string[];
}

export interface AdminMemberListDTO {
  items: AdminMemberCardDTO[];
  total: number;
  page: number;
  pageSize: number;
}

export interface FlaggedMemberDTO {
  id: string;
  slug: string;
  handle: string;
  initials: string;
  tone: BadgeTone;
  avatarUrl: string | null;
  openReportCount: number;
  topReasonCode: string | null;
  moderationState: ModerationState;
  joinedAt: string;
  latestReportDetail: string | null;
}

export interface AdminMemberModerationEntryDTO {
  tone: 'good' | 'neutral' | 'bad';
  action: string;
  reasonCode: string | null;
  actorName: string | null;
  note: string | null;
  at: string;
  reportId: string | null;
}

export interface AdminMemberDetailDTO {
  id: string;
  slug: string;
  name: string;
  initials: string;
  tone: BadgeTone;
  pronouns: string | null;
  verified: boolean;
  /** The member's platform role, driving the drawer's role control. */
  role: UserRole;
  /** A non-human house account (genesis) — its role is not editable, so the
   *  drawer disables the control and says why. */
  isSystem: boolean;
  avatarUrl: string | null;
  vouchCount: number;
  /** How many members this member has vouched FOR (not withdrawn) — the
   *  outbound side of the trust graph, distinct from `vouchCount` (inbound). */
  outboundVouchCount: number;
  joinedAt: string;
  openReportCount: number;
  communities: { name: string; role: AdminMemberCommunityRole }[];
  contributions: { kind: string; detail: string | null; at: string }[];
  moderationTimeline: AdminMemberModerationEntryDTO[];
  graph: { center: VouchAvatarDTO; nodes: VouchGraphNodeDTO[] };
  /** Additive functional grants (`STAFF_ROLES`) this member holds — see
   *  `AdminMemberCardDTO.staffRoles`. Drives the drawer's "Roles & access"
   *  toggle list. */
  staffRoles: string[];
  /**
   * The masked form of the address this member signs in with, e.g.
   * `a\u2022\u2022\u2022a@gmail.com`. Enough to recognise the account in a
   * support ticket; the whole value comes from
   * `GET /admin/members/:id/sign-in-email`, which records the read.
   *
   * `null` only where the auth row itself could not be read — the same
   * fallback that defaults `role` to `member` here, and what a profile left
   * behind by an erased user row looks like. The console renders that case as
   * its own sentence rather than an empty field, because a blank value and "we
   * hold nothing here" mean different things to an operator.
   */
  signInEmailMasked: string | null;
  /** `User.hasInviteAccess`: false while an admin has paused this member's
   *  invites (`PATCH /admin/members/:id/invite-access`). */
  hasInviteAccess: boolean;
  /** Invites this member sent that are still Pending and unexpired, so the
   *  drawer can say how many open links a pause leaves standing. */
  pendingInviteCount: number;
}

export function toAdminMemberCard(input: {
  profile: {
    userId: string;
    slug: string;
    firstName: string;
    lastName: string;
    pronouns: string | null;
    tagline: string | null;
    avatarUrl: string | null;
    verified: boolean;
    joinedAt: Date;
  };
  role: UserRole;
  openReportCount: number | null;
  communities: string[];
  vouchCount: number;
  vouchedBy: VouchAvatarDTO[];
  staffRoles: string[];
}): AdminMemberCardDTO {
  const { profile } = input;
  return {
    id: profile.userId,
    slug: profile.slug,
    name: `${profile.firstName} ${profile.lastName}`.trim(),
    initials: initialsFor(profile.firstName, profile.lastName),
    tone: toneFor(profile.slug),
    pronouns: profile.pronouns,
    verified: profile.verified,
    role: input.role,
    openReportCount: input.openReportCount,
    joinedAt: profile.joinedAt.toISOString(),
    tagline: profile.tagline,
    communities: input.communities,
    avatarUrl: profile.avatarUrl,
    vouchCount: input.vouchCount,
    vouchedBy: input.vouchedBy,
    staffRoles: input.staffRoles,
  };
}

export function toFlaggedMember(input: {
  profile: {
    userId: string;
    slug: string;
    firstName: string;
    lastName: string;
    avatarUrl: string | null;
    joinedAt: Date;
  };
  openReportCount: number;
  moderation: { suspended: boolean; frozen: boolean };
  topReasonCode: string | null;
  latestReportDetail: string | null;
}): FlaggedMemberDTO {
  const { profile } = input;
  return {
    id: profile.userId,
    slug: profile.slug,
    handle: `@${profile.slug}`,
    initials: initialsFor(profile.firstName, profile.lastName),
    tone: toneFor(profile.slug),
    avatarUrl: profile.avatarUrl,
    openReportCount: input.openReportCount,
    topReasonCode: input.topReasonCode,
    moderationState: moderationStateFor({
      suspended: input.moderation.suspended,
      frozen: input.moderation.frozen,
      openReportCount: input.openReportCount,
    }),
    joinedAt: profile.joinedAt.toISOString(),
    latestReportDetail: input.latestReportDetail,
  };
}

export function toAdminMemberDetail(input: {
  profile: {
    userId: string;
    slug: string;
    firstName: string;
    lastName: string;
    pronouns: string | null;
    avatarUrl: string | null;
    verified: boolean;
    joinedAt: Date;
  };
  role: UserRole;
  isSystem: boolean;
  openReportCount: number;
  vouchCount: number;
  outboundVouchCount: number;
  communities: { name: string; role: AdminMemberCommunityRole }[];
  contributions: { kind: string; detail: string | null; at: Date }[];
  moderationTimeline: {
    tone: 'good' | 'neutral' | 'bad';
    action: string;
    reasonCode: string | null;
    actorName: string | null;
    note: string | null;
    at: Date;
    reportId: string | null;
  }[];
  graph: { center: VouchAvatarDTO; nodes: VouchGraphNodeDTO[] };
  staffRoles: string[];
  /** The RAW address off the auth row, masked here and nowhere else. This
   *  mapper is the boundary the full value must not cross: callers pass what
   *  they read, and what reaches the wire is `signInEmailMasked`. */
  signInEmail: string | null;
  hasInviteAccess: boolean;
  pendingInviteCount: number;
}): AdminMemberDetailDTO {
  const { profile } = input;
  return {
    id: profile.userId,
    slug: profile.slug,
    name: `${profile.firstName} ${profile.lastName}`.trim(),
    initials: initialsFor(profile.firstName, profile.lastName),
    tone: toneFor(profile.slug),
    pronouns: profile.pronouns,
    verified: profile.verified,
    role: input.role,
    isSystem: input.isSystem,
    avatarUrl: profile.avatarUrl,
    vouchCount: input.vouchCount,
    outboundVouchCount: input.outboundVouchCount,
    joinedAt: profile.joinedAt.toISOString(),
    openReportCount: input.openReportCount,
    communities: input.communities,
    staffRoles: input.staffRoles,
    contributions: input.contributions.map((contribution) => ({
      kind: contribution.kind,
      detail: contribution.detail,
      at: contribution.at.toISOString(),
    })),
    moderationTimeline: input.moderationTimeline.map((entry) => ({
      tone: entry.tone,
      action: entry.action,
      reasonCode: entry.reasonCode,
      actorName: entry.actorName,
      note: entry.note,
      at: entry.at.toISOString(),
      reportId: entry.reportId,
    })),
    graph: input.graph,
    signInEmailMasked: input.signInEmail
      ? maskEmailAddress(input.signInEmail)
      : null,
    hasInviteAccess: input.hasInviteAccess,
    pendingInviteCount: input.pendingInviteCount,
  };
}

/* ── Role change (PATCH /admin/members/:id/role) ─────────────────────────── */

/** The minimal shape returned after a role change, so the admin UI can patch
 *  the roster/drawer in place without re-fetching the whole member. */
export interface AdminMemberRoleDTO {
  id: string;
  slug: string;
  role: UserRole;
  isSystem: boolean;
}

export function toAdminMemberRole(input: {
  userId: string;
  slug: string;
  role: UserRole;
  isSystem: boolean;
}): AdminMemberRoleDTO {
  return {
    id: input.userId,
    slug: input.slug,
    role: input.role,
    isSystem: input.isSystem,
  };
}

/* ── Invite access (PATCH /admin/members/:id/invite-access) ──────────────── */

/** Returned after an invite-access change (or a no-op), so the admin UI can
 *  patch the drawer in place. */
export interface AdminMemberInviteAccessDTO {
  userId: string;
  slug: string;
  hasInviteAccess: boolean;
}

/**
 * One member holding at least one additive staff-role grant, for the
 * `/admin/staff` roster. Deliberately NOT served from `GET /platform/staff`:
 * that roster is readable by every active member (it badges moderators and
 * admins across the app), and who holds which functional grant is operational
 * information for the people running the place, so it stays behind the
 * admin-only members controller.
 */
export interface AdminStaffRoleHolderDTO {
  id: string;
  slug: string;
  firstName: string;
  lastName: string;
  platformRole: UserRole;
  staffRoles: string[];
}

/**
 * One staff-role grant as the `/admin/staff` roster renders it: the role and
 * when it was handed over (`user_staff_roles.granted_at`, ISO).
 */
export interface AdminStaffGrantDTO {
  role: StaffRoleId;
  grantedAt: string;
}

/**
 * One staff person on the redesigned `/admin/staff` page, served by
 * `GET /admin/members/staff-roster`. A single row per person carries their
 * account tier, their account state and every grant they hold, so the page
 * reads one endpoint and can show each face.
 *
 * The tier and status are spelled as the enums' wire values (template literal
 * types over `UserRole` / `UserStatus`), which keeps this contract exactly the
 * union the frontend is written against while the entity enums stay the
 * source of truth.
 */
export interface AdminStaffRosterRowDTO {
  id: string;
  slug: string;
  firstName: string;
  lastName: string;
  /** Honours the member's "Show your photo" toggle (`toVisibleAvatarUrl`). */
  avatarUrl: string | null;
  platformRole: `${UserRole}`;
  status: `${UserStatus}`;
  /** ISO timestamp of `User.createdAt`. */
  joinedAt: string;
  /** Every grant held, badged or unbadged, in `STAFF_ROLES` registry order. */
  grants: AdminStaffGrantDTO[];
}
