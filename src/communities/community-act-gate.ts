import { HttpException } from '@nestjs/common';
import {
  type CommunityRefusalCode,
  communityRefusal,
} from './community-refusals';
import { RosterRole } from './entities/community-member.entity';
import { AccessTier, Community } from './entities/community.entity';

/**
 * The community act gate: may this caller do this act in this community?
 *
 * A caller names an ACT (manage as staff, contribute to the board, speak for
 * the community, ...) and hands in what it already read: the community and
 * the caller's role in it. The gate applies the checks every act shares in
 * one fixed order and either returns the role or throws the act's coded
 * refusal from the community refusal catalog:
 *
 *   1. taken down: a community a QueerPulse moderator hid or removed. A
 *      non-staff caller hears the 404 an unknown slug answers. What staff
 *      hear depends on the act's `takedown` kind:
 *        - `open`: the takedown is not read at all
 *        - `hiddenExceptStaff`: staff pass (they keep reading and moderating
 *          the board), and the state is read only for a non-staff caller
 *        - `closedToAll`: staff hear 403 `COMMUNITY_TAKEN_DOWN`, so the
 *          state is read for every caller
 *      Takedown comes first so a non-staff caller of a staff act hears the
 *      404 and learns nothing about whether the community is there (R3-09).
 *   2. private outsider: a `private` community and no role 404s, the same
 *      404 an unknown slug answers, so existence stays the secret (SEC-41)
 *   3. no role: a caller off the roster gets the act's `noRole` refusal
 *   4. below tier: a role under the act's tier gets its `belowTier` refusal
 *   5. archived: an archived community refuses the write (some acts only)
 *   6. frozen: a frozen community refuses new activity, staff exempt (some
 *      acts only)
 *
 * The role is the EFFECTIVE role (`resolveEffectiveRole`): parent staff act
 * inside a space on the role they inherit. Loading the community and the role
 * stays with the caller, whose repository reads (and their spec mocks) are
 * unchanged; the gate decides.
 *
 * Every act is a row in `COMMUNITY_ACTS`, a complete `Record`, so an act
 * added to the union without a row fails the build.
 *
 * The product decisions the rows carry:
 *   - D1: an archived community is read-only. Every staff, board and forum
 *     write act answers 409 `COMMUNITY_ARCHIVED`, one code and one sentence
 *     everywhere.
 *   - D3: nobody speaks for a taken-down community. Its staff can no longer
 *     act in its name (`closedToAll` on every staff write), and outsiders
 *     get the 404 they get everywhere else for a taken-down community.
 *   - D4: a caller off the roster and a plain member of a staff act hear the
 *     same sentence, `COMMUNITY_STAFF_ROLE_REQUIRED`.
 *   - D2: a freeze blocks a new forum thread the way it blocks a new board
 *     post (`contributeToForum`).
 *
 * Out of the gate on purpose: joining, the detail read, the roster read and
 * the public gate card (each has its own sequence with an invitation
 * exception), owner-of-record checks read from `Community.ownerId`, and
 * platform-role checks (`UserRole`), which are not roster tiers.
 */

/** The roster tiers every community permission check is one of. */
export type RosterTier = 'member' | 'staff' | 'ownerLevel';

/**
 * The roles in each tier.
 *  - `staff` is the moderation tier: owner, co-owner and moderator. A
 *    co-owner holds owner-level powers inside the community by design.
 *  - `ownerLevel` is the governance tier: owner and co-owner, moderators left
 *    out on purpose (privacy settings, acting on a moderator, giving).
 *  - The owner-only tier lives outside this table: it reads
 *    `Community.ownerId` through `isCommunityOwnerOfRecord`.
 */
export const ROSTER_TIER_ROLES: Record<RosterTier, readonly RosterRole[]> = {
  member: [
    RosterRole.Owner,
    RosterRole.CoOwner,
    RosterRole.Mod,
    RosterRole.Member,
  ],
  staff: [RosterRole.Owner, RosterRole.CoOwner, RosterRole.Mod],
  ownerLevel: [RosterRole.Owner, RosterRole.CoOwner],
};

/** Whether a role (or no role) sits in a tier. No role is in no tier. */
export function isRoleInTier(
  role: RosterRole | null | undefined,
  tier: RosterTier,
): role is RosterRole {
  return role != null && ROSTER_TIER_ROLES[tier].includes(role);
}

/**
 * The owner-only tier, the one check for it: the owner-only tier reads
 * `Community.ownerId`, the owner of record, and never a roster role. True
 * when `userId` owns `community`, or owns `parent` when a parent is passed
 * (a call site where the parent's owner holds the same power over a space).
 */
export function isCommunityOwnerOfRecord(
  community: Pick<Community, 'ownerId'>,
  userId: string,
  parent?: Pick<Community, 'ownerId'> | null,
): boolean {
  if (community.ownerId === userId) return true;
  return parent != null && parent.ownerId === userId;
}

/** Every act the gate decides. */
export type CommunityAct =
  | 'readAsMember'
  | 'actAsMember'
  | 'manageAsStaff'
  | 'readAsStaff'
  | 'governAsOwnerLevel'
  | 'speakForCommunity'
  | 'moderateCommunity'
  | 'freezeCommunity'
  | 'unfreezeCommunity'
  | 'joinTheBoard'
  | 'contributeToBoard'
  | 'editOnBoard'
  | 'retractFromBoard'
  | 'readBoardReports'
  | 'contributeToForum';

/**
 * How an act treats a community a QueerPulse moderator took down (hid or
 * removed). Every kind that reads the state answers a non-staff caller with
 * the unknown-slug 404.
 *  - `open`: the takedown state is not read.
 *  - `hiddenExceptStaff`: staff pass; the state is read only for a caller
 *    who is not staff.
 *  - `closedToAll`: staff hear 403 `COMMUNITY_TAKEN_DOWN`; the state is read
 *    for every caller.
 */
export type CommunityActTakedown = 'open' | 'hiddenExceptStaff' | 'closedToAll';

/** One act's rules. */
export interface CommunityActSpec {
  /** The lowest tier that passes. */
  tier: RosterTier;
  /** The refusal for a caller with no role (after the private 404). */
  noRole: CommunityRefusalCode;
  /** The refusal for a role under `tier`; unused for the `member` tier. */
  belowTier: CommunityRefusalCode;
  /** How a taken-down community answers (see `CommunityActTakedown`). */
  takedown: CommunityActTakedown;
  /** The refusal for an archived community, or null when the act allows it. */
  archived: CommunityRefusalCode | null;
  /** The refusal for a frozen community (staff exempt), or null. */
  frozen: CommunityRefusalCode | null;
}

const ROSTER_ONLY: CommunityRefusalCode =
  'COMMUNITY_ROSTER_MEMBERSHIP_REQUIRED';

/**
 * Every act's rules, matching the call sites they replace (see each row).
 * `belowTier` repeats `noRole` on `member`-tier rows, where it never fires.
 */
export const COMMUNITY_ACTS: Record<CommunityAct, CommunityActSpec> = {
  // A member-scoped read (`resolveMemberCommunity`): Library shelf, owner
  // review state. Archived communities stay readable to their roster.
  readAsMember: {
    tier: 'member',
    noRole: ROSTER_ONLY,
    belowTier: ROSTER_ONLY,
    takedown: 'open',
    archived: null,
    frozen: null,
  },
  // A member-scoped write through `assertMemberBySlug` (card programs,
  // creator drafts). The caller loads the community live, so an archived
  // one already 404'd.
  actAsMember: {
    tier: 'member',
    noRole: ROSTER_ONLY,
    belowTier: ROSTER_ONLY,
    takedown: 'open',
    archived: null,
    frozen: null,
  },
  // `resolveStaffCommunity`: staff WRITES (bans, ratification decisions,
  // invites, resource writes, support offer replies, ban evasion
  // escalations). Nobody acts for a taken-down community (D3), and an
  // archived one is read-only (D1).
  manageAsStaff: {
    tier: 'staff',
    noRole: 'COMMUNITY_STAFF_ROLE_REQUIRED',
    belowTier: 'COMMUNITY_STAFF_ROLE_REQUIRED',
    takedown: 'closedToAll',
    archived: 'COMMUNITY_ARCHIVED',
    frozen: null,
  },
  // `resolveStaffCommunityForRead` and `assertStaffForReadBySlug`: staff
  // READS (ban and ratification lists, invite candidates and the pending
  // list, governance history, the support offer list, ban evasion lists, the
  // tag request log, insights, space request status, the card holder list,
  // card scan counts, the join request list). Staff keep reading a
  // taken-down community, the board's rule.
  readAsStaff: {
    tier: 'staff',
    noRole: 'COMMUNITY_STAFF_ROLE_REQUIRED',
    belowTier: 'COMMUNITY_STAFF_ROLE_REQUIRED',
    takedown: 'hiddenExceptStaff',
    archived: null,
    frozen: null,
  },
  // `resolveOwnerLevelCommunity`: the giving section.
  governAsOwnerLevel: {
    tier: 'ownerLevel',
    noRole: ROSTER_ONLY,
    belowTier: 'COMMUNITY_OWNER_LEVEL_REQUIRED',
    takedown: 'closedToAll',
    archived: 'COMMUNITY_ARCHIVED',
    frozen: null,
  },
  // `assertOwnerOrModBySlug`: speaking for a community from another feature
  // (volunteering attribution, events, membership card writes, space
  // creation). A caller off the roster hears the same sentence as a plain
  // member (D4).
  speakForCommunity: {
    tier: 'staff',
    noRole: 'COMMUNITY_STAFF_ROLE_REQUIRED',
    belowTier: 'COMMUNITY_STAFF_ROLE_REQUIRED',
    takedown: 'closedToAll',
    archived: 'COMMUNITY_ARCHIVED',
    frozen: null,
  },
  // `CommunitiesService.assertOwnerOrMod`: settings, join request answers,
  // tag requests, roster changes. Same sentence as the other staff acts, so
  // a co-owner is named in it. The archive check lives here alone; the
  // callers carry none of their own.
  moderateCommunity: {
    tier: 'staff',
    noRole: 'COMMUNITY_STAFF_ROLE_REQUIRED',
    belowTier: 'COMMUNITY_STAFF_ROLE_REQUIRED',
    takedown: 'closedToAll',
    archived: 'COMMUNITY_ARCHIVED',
    frozen: null,
  },
  freezeCommunity: {
    tier: 'staff',
    noRole: 'COMMUNITY_FREEZE_STAFF_ONLY',
    belowTier: 'COMMUNITY_FREEZE_STAFF_ONLY',
    takedown: 'closedToAll',
    archived: null,
    frozen: null,
  },
  unfreezeCommunity: {
    tier: 'staff',
    noRole: 'COMMUNITY_UNFREEZE_STAFF_ONLY',
    belowTier: 'COMMUNITY_UNFREEZE_STAFF_ONLY',
    takedown: 'closedToAll',
    archived: null,
    frozen: null,
  },
  // `CommunityPostsService.assertMember`: on the roster at any role. Deletes,
  // restores and taking back a reaction stay open in a taken-down community.
  joinTheBoard: {
    tier: 'member',
    noRole: ROSTER_ONLY,
    belowTier: ROSTER_ONLY,
    takedown: 'open',
    archived: null,
    frozen: null,
  },
  // New posts, replies, reactions and likes: the write check, then archive,
  // then freeze.
  contributeToBoard: {
    tier: 'member',
    noRole: ROSTER_ONLY,
    belowTier: ROSTER_ONLY,
    takedown: 'hiddenExceptStaff',
    archived: 'COMMUNITY_ARCHIVED',
    frozen: 'COMMUNITY_UNDER_REVIEW_FROZEN',
  },
  // Post and reply edits: the write check, then archive. A freeze leaves
  // edits to existing content open.
  editOnBoard: {
    tier: 'member',
    noRole: ROSTER_ONLY,
    belowTier: ROSTER_ONLY,
    takedown: 'hiddenExceptStaff',
    archived: 'COMMUNITY_ARCHIVED',
    frozen: null,
  },
  // Deletes, restores and taking back a reaction or like: the roster check,
  // then archive.
  retractFromBoard: {
    tier: 'member',
    noRole: ROSTER_ONLY,
    belowTier: ROSTER_ONLY,
    takedown: 'open',
    archived: 'COMMUNITY_ARCHIVED',
    frozen: null,
  },
  // The community's report queue.
  readBoardReports: {
    tier: 'staff',
    noRole: ROSTER_ONLY,
    belowTier: 'COMMUNITY_REPORTS_STAFF_ONLY',
    takedown: 'open',
    archived: null,
    frozen: null,
  },
  // A new forum thread in a community: the same rules as a new board post,
  // so a freeze blocks it too (D2).
  contributeToForum: {
    tier: 'member',
    noRole: ROSTER_ONLY,
    belowTier: ROSTER_ONLY,
    takedown: 'hiddenExceptStaff',
    archived: 'COMMUNITY_ARCHIVED',
    frozen: 'COMMUNITY_UNDER_REVIEW_FROZEN',
  },
};

/** Why the gate refused, in check order. */
export type CommunityActRefusalReason =
  | 'takenDown'
  | 'takenDownForStaff'
  | 'privateOutsider'
  | 'noRole'
  | 'belowTier'
  | 'archived'
  | 'frozen';

/** What the gate needs to decide, read by the caller. */
export interface CommunityActFacts {
  accessTier: AccessTier;
  isArchived: boolean;
  isFrozen: boolean;
  /** Whether a moderator hid or removed the community itself. */
  isTakenDown: boolean;
  /** The caller's effective role, or null when they hold none. */
  role: RosterRole | null;
}

export type CommunityActDecision =
  | { isAllowed: true; role: RosterRole }
  | { isAllowed: false; reason: CommunityActRefusalReason };

/**
 * The gate's decision, with no reads and no throw: the test surface. Checks
 * run in the order the module comment lists.
 */
export function decideCommunityAct(
  act: CommunityAct,
  facts: CommunityActFacts,
): CommunityActDecision {
  const spec = COMMUNITY_ACTS[act];
  const isStaff = isRoleInTier(facts.role, 'staff');
  if (spec.takedown !== 'open' && facts.isTakenDown) {
    if (!isStaff) {
      return { isAllowed: false, reason: 'takenDown' };
    }
    if (spec.takedown === 'closedToAll') {
      return { isAllowed: false, reason: 'takenDownForStaff' };
    }
  }
  if (facts.role == null) {
    return {
      isAllowed: false,
      reason:
        facts.accessTier === AccessTier.Private ? 'privateOutsider' : 'noRole',
    };
  }
  if (!isRoleInTier(facts.role, spec.tier)) {
    return { isAllowed: false, reason: 'belowTier' };
  }
  if (spec.archived !== null && facts.isArchived) {
    return { isAllowed: false, reason: 'archived' };
  }
  if (spec.frozen !== null && facts.isFrozen && !isStaff) {
    return { isAllowed: false, reason: 'frozen' };
  }
  return { isAllowed: true, role: facts.role };
}

/** The coded refusal an act answers a reason with. */
export function communityActRefusal(
  act: CommunityAct,
  reason: CommunityActRefusalReason,
): HttpException {
  const spec = COMMUNITY_ACTS[act];
  switch (reason) {
    case 'takenDown':
    case 'privateOutsider':
      return communityRefusal('COMMUNITY_NOT_FOUND');
    case 'takenDownForStaff':
      return communityRefusal('COMMUNITY_TAKEN_DOWN');
    case 'noRole':
      return communityRefusal(spec.noRole);
    case 'belowTier':
      return communityRefusal(spec.belowTier);
    // `decideCommunityAct` answers these two only for an act whose row names
    // the refusal, so the fallbacks never fire.
    case 'archived':
      return communityRefusal(spec.archived ?? 'COMMUNITY_ARCHIVED');
    case 'frozen':
      return communityRefusal(spec.frozen ?? 'COMMUNITY_UNDER_REVIEW_FROZEN');
  }
}

/**
 * The community fields an act reads. `archivedAt` and `frozenAt` may be left
 * out by a caller whose act checks neither; an act that checks one refuses
 * to run without it, so a narrow `select` can never read as "not archived".
 */
export type CommunityActSubject = Pick<Community, 'accessTier'> &
  Partial<Pick<Community, 'archivedAt' | 'frozenAt'>>;

/**
 * Run the gate on what the caller read and return the caller's role, or
 * throw the act's coded refusal.
 *
 * `isTakenDown` is read for every caller of a `closedToAll` act, and for a
 * non-staff caller of a `hiddenExceptStaff` act (the same lazy read the
 * board's write gate made before). An `open` act never reads it.
 */
export async function enforceCommunityAct(
  act: CommunityAct,
  input: {
    community: CommunityActSubject;
    role: RosterRole | null;
    /** Required by an act whose row reads takedown (any kind but `open`). */
    isTakenDown?: () => Promise<boolean>;
  },
): Promise<RosterRole> {
  const spec = COMMUNITY_ACTS[act];
  const { community } = input;
  if (spec.takedown !== 'open' && input.isTakenDown === undefined) {
    throw new Error(`community act ${act} needs the takedown state`);
  }
  if (spec.archived !== null && community.archivedAt === undefined) {
    throw new Error(`community act ${act} needs the community's archivedAt`);
  }
  if (spec.frozen !== null && community.frozenAt === undefined) {
    throw new Error(`community act ${act} needs the community's frozenAt`);
  }
  const shouldReadTakedown =
    spec.takedown === 'closedToAll' ||
    (spec.takedown === 'hiddenExceptStaff' &&
      !isRoleInTier(input.role, 'staff'));
  const isTakenDown =
    shouldReadTakedown && input.isTakenDown ? await input.isTakenDown() : false;
  const decision = decideCommunityAct(act, {
    accessTier: community.accessTier,
    isArchived: community.archivedAt != null,
    isFrozen: community.frozenAt != null,
    isTakenDown,
    role: input.role,
  });
  if (!decision.isAllowed) {
    throw communityActRefusal(act, decision.reason);
  }
  return decision.role;
}
