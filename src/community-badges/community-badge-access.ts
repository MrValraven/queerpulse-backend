import { Repository } from 'typeorm';
import { isRoleInTier } from '../communities/community-act-gate';
import { membersOnlyException } from '../communities/community-gate';
import { CommunityMembershipService } from '../communities/community-membership.service';
import { assertCommunityBoardReadable } from '../communities/community-read-gate';
import { communityRefusal } from '../communities/community-refusals';
import {
  isCommunityOwnerLevelRole,
  isCommunityStaffRole,
  communityTakedownProbe,
  loadCommunityOr404,
} from '../communities/community-staff-access';
import { RosterRole } from '../communities/entities/community-member.entity';
import {
  AccessTier,
  Community,
} from '../communities/entities/community.entity';
import { ContentModerationService } from '../content-moderation/content-moderation.service';
import {
  CommunityBadgeRefusalCode,
  communityBadgeError,
  spaceFeatureUnavailableError,
} from './community-badges.constants';

/** What every badge, gift and flair route gets back once access passes: the
 *  community and the caller's effective role in it (null for a non-member who
 *  may still read a public community). */
export interface CommunityBadgeAccess {
  community: Community;
  role: RosterRole | null;
}

/** The role a route demands: any roster role, staff (owner, co-owner or
 *  moderator) or owner-level (owner or co-owner). */
export type CommunityBadgeRoleTier = 'member' | 'staff' | 'owner_level';

/** The collaborators the access functions read, kept as plain dependencies so
 *  no module registration is needed. */
export interface CommunityBadgeAccessDeps {
  communities: Repository<Community>;
  membership: Pick<CommunityMembershipService, 'effectiveRole'>;
  contentModeration: Pick<ContentModerationService, 'stateFor'>;
}

/** Whether a role satisfies a tier. A null role fails every tier. */
function roleMeetsTier(
  role: RosterRole | null,
  tier: CommunityBadgeRoleTier,
): boolean {
  if (role === null) {
    return false;
  }
  if (tier === 'owner_level') {
    return isCommunityOwnerLevelRole(role);
  }
  if (tier === 'staff') {
    return isCommunityStaffRole(role);
  }
  return true;
}

/** A private community answers an outsider with the same 404 as a missing
 *  slug, `COMMUNITY_NOT_FOUND`, so the two bodies are indistinguishable. */
function assertPrivateOutsiderSees404(
  community: Community,
  role: RosterRole | null,
): void {
  if (role === null && community.accessTier === AccessTier.Private) {
    throw communityRefusal('COMMUNITY_NOT_FOUND');
  }
}

/** A taken-down community answers a badge or gift write, and a staff or
 *  owner-level read, by the caller's roster tier (D3), before the private 404
 *  and the role checks (R3-09), so a caller outside the staff learns nothing
 *  about whether it exists:
 *   - outside the staff tier: 404 `COMMUNITY_NOT_FOUND`, the unknown-slug
 *     answer, the same as the community staff read (`readAsStaff`)
 *   - staff on a staff or owner-level write: 403 `COMMUNITY_TAKEN_DOWN`,
 *     because nobody speaks for a taken-down community
 *   - staff on a member write (wearing a flair): passes, the board's rule for
 *     member writes
 *   - staff on a staff or owner-level read: passes, staff keep reading
 *  A member-tier or tier-less read skips the state read and stays as it was,
 *  and so does a staff read. `tier` is null for a route that names no role
 *  tier. */
async function assertTakedown(
  deps: CommunityBadgeAccessDeps,
  community: Community,
  role: RosterRole | null,
  input: { isWrite: boolean; tier: CommunityBadgeRoleTier | null },
): Promise<void> {
  const isStaffTierRead =
    !input.isWrite &&
    (input.tier === 'staff' || input.tier === 'owner_level') &&
    !isRoleInTier(role, 'staff');
  if (!input.isWrite && !isStaffTierRead) {
    return;
  }
  const isTakenDown = await communityTakedownProbe(
    deps.contentModeration,
    community,
  )();
  if (!isTakenDown) {
    return;
  }
  if (!isRoleInTier(role, 'staff')) {
    throw communityRefusal('COMMUNITY_NOT_FOUND');
  }
  if (
    input.isWrite &&
    (input.tier === 'staff' || input.tier === 'owner_level')
  ) {
    throw communityRefusal('COMMUNITY_TAKEN_DOWN');
  }
}

/** An archived community answers a write with 409 `COMMUNITY_ARCHIVED` (D1).
 *  Called only after the roster and tier checks, so a private outsider has
 *  already heard 404 and a caller below the tier has heard the route's own
 *  refusal. */
function assertNotArchivedForWrite(
  community: Community,
  isWrite: boolean,
): void {
  if (isWrite && community.archivedAt != null) {
    throw communityRefusal('COMMUNITY_ARCHIVED');
  }
}

/** Every badge, gift and flair route refuses a space, after access passes. */
function assertNotSpace(community: Community): void {
  if (community.parentId) {
    throw spaceFeatureUnavailableError();
  }
}

/**
 * Resolve a community for a route that demands a role tier. Refusals come in
 * this order: unknown slug 404, the takedown answer for a write, or a staff
 * or owner-level read by a caller outside the staff, on a taken-down
 * community (see `assertTakedown`), a private outsider 404, the route's own
 * refusal code when the role misses the tier, 409 `COMMUNITY_ARCHIVED` for a
 * write on an archived community, then the space refusal. Reads load the
 * archived community like any other.
 */
export async function resolveForRole(
  deps: CommunityBadgeAccessDeps,
  input: {
    slug: string;
    userId: string;
    isWrite: boolean;
    tier: CommunityBadgeRoleTier;
    refusalCode: CommunityBadgeRefusalCode | 'COMMUNITY_MEMBERS_ONLY';
  },
): Promise<CommunityBadgeAccess> {
  const community = await loadCommunityOr404(deps.communities, input.slug);
  const role = await deps.membership.effectiveRole(community, input.userId);
  await assertTakedown(deps, community, role, input);
  assertPrivateOutsiderSees404(community, role);
  if (!roleMeetsTier(role, input.tier)) {
    throw input.refusalCode === 'COMMUNITY_MEMBERS_ONLY'
      ? membersOnlyException()
      : communityBadgeError(input.refusalCode);
  }
  assertNotArchivedForWrite(community, input.isWrite);
  assertNotSpace(community);
  return { community, role };
}

/**
 * Resolve a community for a read that answers like the post board: no archive
 * filter, the board read gate (404 private, COMMUNITY_MEMBERS_ONLY gated,
 * takedown and archive closures), then the space refusal.
 */
export async function resolveForBoardRead(
  deps: CommunityBadgeAccessDeps,
  input: { slug: string; userId: string },
): Promise<CommunityBadgeAccess> {
  const community = await loadCommunityOr404(deps.communities, input.slug);
  const role = await deps.membership.effectiveRole(community, input.userId);
  await assertCommunityBoardReadable({
    community,
    viewerRole: role,
    communities: deps.communities,
    contentModeration: deps.contentModeration,
  });
  assertNotSpace(community);
  return { community, role };
}

/**
 * Resolve a community for a route that decides on the gift itself and needs
 * no role: a write on a taken-down community answers a caller outside the
 * staff with 404 first, then a private outsider 404s, then 409
 * `COMMUNITY_ARCHIVED` for a write on an archived community, then the space
 * refusal. Staff pass the takedown here, as on any member write.
 */
export async function resolveForAnyCaller(
  deps: CommunityBadgeAccessDeps,
  input: { slug: string; userId: string; isWrite: boolean },
): Promise<CommunityBadgeAccess> {
  const community = await loadCommunityOr404(deps.communities, input.slug);
  const role = await deps.membership.effectiveRole(community, input.userId);
  await assertTakedown(deps, community, role, {
    isWrite: input.isWrite,
    tier: null,
  });
  assertPrivateOutsiderSees404(community, role);
  assertNotArchivedForWrite(community, input.isWrite);
  assertNotSpace(community);
  return { community, role };
}
