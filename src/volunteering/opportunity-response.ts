import { MemberRef } from '../common/member-ref';
import {
  OpportunityCause,
  OpportunityCommitLevel,
  OpportunityCommitment,
  OpportunityStatus,
  OpportunityTask,
  VolunteerOpportunity,
} from './entities/volunteer-opportunity.entity';
import {
  SignupStatus,
  VolunteerSignup,
} from './entities/volunteer-signup.entity';

/**
 * Deliberately kept file-local rather than imported from `partners/`:
 * this is the minimal shape every mapper here needs, and it's structurally
 * identical to (duck-type compatible with) the `{slug,name,logo}` refs
 * `PartnersService.refsByIds` returns, so no import/cycle is required.
 * `VolunteeringService` resolves `opportunity.partnerId` to one of these via
 * `partnerRefsForMany`, `null` when there's no linked partner.
 */
export interface PartnerRef {
  slug: string;
  name: string;
  /** The partner's short text mark (initials like "IP"), shown as the card's
   * logo tile. It is plain text, so it needs no URL resolution. */
  logo: string;
}

/**
 * File-local like `PartnerRef`, resolved from `opportunity.communityId` via
 * `CommunityMembershipService.refsByIds`
 * (`VolunteeringService.communityRefsForMany`), which turns the raw stored
 * avatar value into `avatarUrl`. `partner` and `community` are
 * structurally independent. The frontend's single combined organization
 * picker is what keeps only one populated per opportunity in practice.
 */
export interface CommunityRef {
  slug: string;
  name: string;
  /** The community's avatar as a fetchable URL, already resolved with
   * `toImageUrl` in `communityRefsForMany`; `null` when the community has no
   * avatar. */
  avatarUrl: string | null;
}

export interface OpportunityCardDTO {
  slug: string;
  org: string;
  partner: PartnerRef | null;
  community: CommunityRef | null;
  role: string;
  // Poster-ordered, one to three. `causes[0]` is the one the card leads with
  // and takes its avatar tint from, so consumers must preserve the order
  // rather than sorting for display.
  causes: OpportunityCause[];
  commit: OpportunityCommitLevel;
  time: string;
  location: string;
  skills: string[];
  desc: string;
  spotsTotal: number;
  spotsFilled: number;
  spotsPct: number;
  status: OpportunityStatus;
  createdAt: string;
}

/**
 * Availability counts for the board's two chip rows, returned alongside every
 * `GET /volunteering` page (`opportunity-board-facets.ts`). Taken over the
 * page's own visibility gates with the counted group's filter lifted, so each
 * number answers "how many would I get if I picked this one, given the other
 * filter I have already chosen". Every enum value is present, zeros included:
 * a 0 is what greys a chip out.
 */
export interface OpportunityBoardFacetCounts {
  /**
   * How many opportunities each time commitment would yield, taken with the
   * `commit` filter lifted and the `cause` filter still applied.
   */
  commit: Record<OpportunityCommitLevel, number>;
  /**
   * How many opportunities each cause would yield, taken with the `cause`
   * filter lifted and the `commit` filter still applied. An opportunity lists
   * one to three causes, so it counts once under each of its causes, and the
   * values can sum past the total.
   */
  cause: Record<OpportunityCause, number>;
  /**
   * How many opportunities the board holds with the `cause` filter lifted and
   * the `commit` filter still applied, each one counted once. The count behind
   * the "Any cause" chip, which `cause` cannot give because causes overlap.
   */
  allCauses: number;
}

export interface OpportunityDetailDTO extends OpportunityCardDTO {
  why: string[];
  tasks: OpportunityTask[];
  commitments: OpportunityCommitment[];
  goodFor: string[];
  teamIntro: string | null;
  /**
   * ENG-474. Active teammates who are in no block with the viewer, and empty
   * for an anonymous reader (`VolunteeringService.visibleMembersFor`).
   * SEC-112: only members who ACCEPTED their team invite are listed.
   */
  team: MemberRef[];
  /**
   * True when the opportunity has at least one accepted teammate on record,
   * for every reader. It names nobody, so an anonymous reader (whose `team` is
   * empty) can still be offered the "see who's in" sign-in prompt.
   */
  hasTeam: boolean;
  /**
   * SEC-112. Poster-only: members the poster invited who have not answered
   * yet, under the same active and block rules as `team`. Empty for every
   * other viewer, so a pending invitee is never named publicly.
   */
  pendingTeam: MemberRef[];
  /**
   * SEC-112. The viewer's own place on the team: `invited` drives the accept
   * and decline offer, `accepted` the "Leave team" action. Null for anyone
   * else, for an anonymous reader, and for an invite the viewer cannot act on
   * (the opportunity closed, or a block with the poster).
   */
  myTeamStatus: MyTeamStatus;
  applyRole: string;
  /** Same three rules as `team`: null when anonymous, inactive or blocked. */
  poster: MemberRef | null;
  /**
   * The applicant-review tier, resolved exactly as
   * `VolunteeringService.canManageApplicants` resolves it for the roster and
   * the accept/decline routes: the poster, OR an owner/mod of the community
   * this opportunity is attributed to. Reveals the applicant roster and the
   * manage entry point, and withdraws the "apply" offer — a community
   * organiser reviewing their own posting is not an applicant to it.
   */
  canReviewApplicants: boolean;
  /**
   * Poster-only, matching `update()`/`close()`'s own guard. Editing and
   * closing speak for the posting itself, so the community's standing roster
   * reviews applicants without inheriting either. Deliberately a separate
   * flag from `canReviewApplicants`: one boolean cannot carry two tiers.
   */
  canEditOpportunity: boolean;
  mySignup: boolean;
}

export type MyTeamStatus = 'invited' | 'accepted' | null;

/**
 * SEC-112. One row of `GET /volunteering/me/team-invites`: an opportunity
 * whose poster named the viewer on its team, still waiting on their answer.
 * Only open, visible opportunities whose poster is in no block with the
 * viewer are listed.
 */
export interface VolunteerTeamInviteDTO {
  slug: string;
  role: string;
  org: string;
  poster: MemberRef | null;
}

export interface VolunteerSignupDTO {
  id: string;
  member: MemberRef | null;
  note: string | null;
  status: SignupStatus;
  decidedAt: string | null;
  createdAt: string;
  /**
   * The completion record (SUS-05), all three moving together: null
   * throughout until the poster confirms the session, then all set. Drives
   * the "mark attended / enter hours / confirm" control on the poster's
   * applicant row, which only appears on an accepted, not-yet-completed
   * signup.
   */
  attended: boolean | null;
  hoursContributed: number | null;
  completedAt: string | null;
}

/**
 * Rounds `spotsFilled/spotsTotal` to a 0..100 percentage, guarding the
 * divide-by-zero case (`spotsTotal <= 0`, which shouldn't happen given
 * `CreateOpportunityDto.spotsTotal`'s `@Min(1)` but is defensive here anyway)
 * by reporting 0 rather than `NaN`/`Infinity`.
 */
function computeSpotsPct(spotsFilled: number, spotsTotal: number): number {
  if (spotsTotal <= 0) return 0;
  return Math.round((spotsFilled / spotsTotal) * 100);
}

export function toOpportunityCard(
  opportunity: VolunteerOpportunity,
  partner: PartnerRef | null,
  community: CommunityRef | null,
  spotsFilled: number,
): OpportunityCardDTO {
  return {
    slug: opportunity.slug,
    org: opportunity.org,
    partner,
    community,
    role: opportunity.role,
    causes: opportunity.causes,
    commit: opportunity.commit,
    time: opportunity.time,
    location: opportunity.location,
    skills: opportunity.skills,
    desc: opportunity.desc,
    spotsTotal: opportunity.spotsTotal,
    spotsFilled,
    spotsPct: computeSpotsPct(spotsFilled, opportunity.spotsTotal),
    status: opportunity.status,
    createdAt: opportunity.createdAt.toISOString(),
  };
}

export function toOpportunityDetail(
  opportunity: VolunteerOpportunity,
  partner: PartnerRef | null,
  community: CommunityRef | null,
  spotsFilled: number,
  team: MemberRef[],
  hasTeam: boolean,
  poster: MemberRef | null,
  canReviewApplicants: boolean,
  canEditOpportunity: boolean,
  mySignup: boolean,
  pendingTeam: MemberRef[] = [],
  myTeamStatus: MyTeamStatus = null,
): OpportunityDetailDTO {
  return {
    ...toOpportunityCard(opportunity, partner, community, spotsFilled),
    why: opportunity.detail.why,
    tasks: opportunity.detail.tasks,
    commitments: opportunity.detail.commitments,
    goodFor: opportunity.detail.goodFor,
    teamIntro: opportunity.detail.teamIntro,
    team,
    hasTeam,
    pendingTeam,
    myTeamStatus,
    applyRole: opportunity.applyRole,
    poster,
    canReviewApplicants,
    canEditOpportunity,
    mySignup,
  };
}

export function toVolunteerSignup(
  signup: VolunteerSignup,
  member: MemberRef | null,
): VolunteerSignupDTO {
  return {
    id: signup.id,
    member,
    note: signup.note,
    status: signup.status,
    decidedAt: signup.decidedAt ? signup.decidedAt.toISOString() : null,
    createdAt: signup.createdAt.toISOString(),
    attended: signup.attended,
    hoursContributed: signup.hoursContributed,
    completedAt: signup.completedAt ? signup.completedAt.toISOString() : null,
  };
}

/**
 * `GET /volunteering/me/contribution`: what the signed-in member has
 * actually contributed, confirmed by someone else. Deliberately narrow: a
 * member's own attested sessions and hours, and nothing about anyone else.
 * `sessionCount` counts sessions recorded as ATTENDED; a recorded no-show is
 * neither counted nor shown back to them.
 */
export interface MyVolunteerContributionDTO {
  sessionCount: number;
  hoursContributed: number;
  /** ISO timestamp of the most recent confirmed session, null if none. */
  lastCompletedAt: string | null;
  /** Accepted signups still waiting on the poster to confirm the session. */
  awaitingConfirmationCount: number;
}

/** One opportunity's slice of the confirmed-hours aggregate. */
export interface VolunteerHoursByOpportunityDTO {
  opportunitySlug: string;
  role: string;
  org: string;
  sessionCount: number;
  hoursContributed: number;
}

/** One community's slice of the confirmed-hours aggregate. Opportunities with
 *  no community attribution are omitted rather than bucketed under a fake
 *  "none" community; the platform total above always covers them. */
export interface VolunteerHoursByCommunityDTO {
  communityId: string;
  sessionCount: number;
  hoursContributed: number;
}

/**
 * THE FUNDER ANSWER: confirmed volunteer hours over a period, platform-wide
 * and broken down per opportunity and per community.
 *
 * An aggregate operational count and nothing else. `volunteerCount` is a
 * DISTINCT count of members, not a list, and no row here is attributable to
 * an individual: this reports what the platform contributed, never what any
 * one person did. The one per-member number that exists,
 * `MyVolunteerContributionDTO`, is readable only by that member about
 * themselves.
 *
 * Only ATTENDED sessions count. A recorded no-show exists in the table so the
 * poster is not asked again, and is excluded from every total here.
 */
export interface VolunteerHoursTotalsDTO {
  /** The window actually applied, echoed back so a caller can label a report
   *  with the period it covers. Null means unbounded on that side. */
  from: string | null;
  to: string | null;
  sessionCount: number;
  hoursContributed: number;
  volunteerCount: number;
  byOpportunity: VolunteerHoursByOpportunityDTO[];
  byCommunity: VolunteerHoursByCommunityDTO[];
}

/** One row of `GET /volunteering/mine`: an opportunity the viewer posted, or
 *  one attributed to a community they own or moderate, annotated with
 *  pending/accepted applicant counts for the manage-applicants dashboard's
 *  opportunity list. */
export interface MyOpportunitySummary {
  slug: string;
  role: string;
  org: string;
  status: OpportunityStatus;
  pendingCount: number;
  acceptedCount: number;
  spotsTotal: number;
  createdAt: string;
}

export function toMyOpportunitySummary(
  opportunity: VolunteerOpportunity,
  pendingCount: number,
  acceptedCount: number,
): MyOpportunitySummary {
  return {
    slug: opportunity.slug,
    role: opportunity.role,
    org: opportunity.org,
    status: opportunity.status,
    pendingCount,
    acceptedCount,
    spotsTotal: opportunity.spotsTotal,
    createdAt: opportunity.createdAt.toISOString(),
  };
}
