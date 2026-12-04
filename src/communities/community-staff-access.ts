import { In, IsNull, Repository } from 'typeorm';
import { ContentModerationService } from '../content-moderation/content-moderation.service';
import {
  ROSTER_TIER_ROLES,
  enforceCommunityAct,
  isRoleInTier,
} from './community-act-gate';
import {
  COMMUNITY_MODERATION_SUBJECT_TYPE,
  assertCommunityInteriorReadable,
} from './community-read-gate';
import { communityRefusal } from './community-refusals';
import {
  CommunityMember,
  RosterRole,
} from './entities/community-member.entity';
import { AccessTier, Community } from './entities/community.entity';
import { resolveEffectiveRole } from './subcommunity-rules';

/**
 * Shared "resolve a community by slug, then place the caller on its roster"
 * steps for the four standalone community endpoints added by this build
 * (resources, invites, bans, owner review). Plain functions taking the
 * caller's own repositories rather than an `@Injectable()`, the same shape
 * `MemberLookup` (`src/common/member-ref.ts`) uses: every one of those
 * services already holds a `Community` + `CommunityMember` repository, so
 * this needs no DI registration of its own.
 *
 * `CommunityMembershipService` covers the older tiers
 * (`assertMemberBySlug`, `assertOwnerOrModBySlug`, `assertStaffForReadBySlug`)
 * and is reused directly
 * wherever those fit. Its owner-or-mod tier admits a co-owner too, the same
 * staff tier as the resolvers below: both read the tiers from the act gate's
 * `ROSTER_TIER_ROLES` (`community-act-gate.ts`), and each resolver here hands
 * its access decision to `enforceCommunityAct`.
 */

/**
 * The roles that may curate a community's shelf, send invites, read and lift
 * bans. Owner-level powers inside one community, which `co_owner` holds by
 * definition. This says nothing about `communities.owner_id`, which still
 * names exactly one accountable owner of record.
 */
export const COMMUNITY_STAFF_ROLES: readonly RosterRole[] =
  ROSTER_TIER_ROLES.staff;

export function isCommunityStaffRole(role: RosterRole): boolean {
  return isRoleInTier(role, 'staff');
}

/**
 * The takedown read the act gate's `isTakenDown` needs: whether a QueerPulse
 * moderator hid or removed the community itself. The same read
 * `CommunityPostsService.enforceBoardAct` makes, shared so every staff
 * resolver and later callers spell it once.
 */
export function communityTakedownProbe(
  contentModeration: Pick<ContentModerationService, 'stateFor'>,
  community: Pick<Community, 'slug'>,
): () => Promise<boolean> {
  return async () => {
    const moderation = await contentModeration.stateFor(
      COMMUNITY_MODERATION_SUBJECT_TYPE,
      community.slug,
    );
    return moderation.hidden || moderation.removed;
  };
}

/**
 * A live community by slug, or a 404. Backs the READ resolvers that keep an
 * archived community hidden (`resolveStaffCommunityForRead`): existence is
 * never leaked, and an archived community has nothing left to curate.
 */
export async function loadActiveCommunityOr404(
  communities: Repository<Community>,
  slug: string,
): Promise<Community> {
  const community = await communities.findOne({
    where: { slug, archivedAt: IsNull() },
  });
  if (!community) {
    throw communityRefusal('COMMUNITY_NOT_FOUND');
  }
  return community;
}

/**
 * A community by slug, or a 404, with no archive filter. Backs
 * `resolveMemberCommunity` (PRD-412): a roster member of an archived
 * community keeps reading its Library shelf and pulse lanes, so the resolver
 * underneath those reads must not 404 the community out from under them.
 * The write resolvers (`resolveStaffCommunity`, `resolveOwnerLevelCommunity`)
 * load through it too, so the act gate answers an archived community with
 * 409 `COMMUNITY_ARCHIVED` after the role checks (D1).
 */
export async function loadCommunityOr404(
  communities: Repository<Community>,
  slug: string,
): Promise<Community> {
  const community = await communities.findOne({ where: { slug } });
  if (!community) {
    throw communityRefusal('COMMUNITY_NOT_FOUND');
  }
  return community;
}

/**
 * The caller's own roster row in a community. Same posture as
 * `CommunityMembershipService.assertMemberBySlug`: a caller with no row gets a
 * 403 that tells them nothing about the community, and on a `private`
 * community a caller with no effective role at all gets the same 404 an
 * unknown slug produces (SEC-41, see `assert404IfPrivateOutsider`). Parent
 * staff on a private space hold no row and still get the 403, because they
 * already know the space exists.
 */
export async function loadMembershipOrRefuse(
  members: Repository<CommunityMember>,
  community: Pick<Community, 'id' | 'parentId' | 'accessTier'>,
  userId: string,
): Promise<CommunityMember> {
  const membership = await members.findOne({
    where: { communityId: community.id, userId },
  });
  if (membership) return membership;
  if (community.accessTier === AccessTier.Private) {
    // A top-level community has no inherited role, so the missing row already
    // answers "no role"; only a space needs the parent read.
    const role = community.parentId
      ? await loadEffectiveCommunityRole(members, community, userId)
      : null;
    assert404IfPrivateOutsider(community, role);
  }
  throw communityRefusal('COMMUNITY_ROSTER_MEMBERSHIP_REQUIRED');
}

/**
 * What the two resolvers below hand back. `role` is the caller's effective
 * role (see `resolveEffectiveRole`). `membership` is the caller's own roster
 * row, and is null when the role is inherited from parent staff on a space,
 * because inheritance writes no row.
 */
export interface ResolvedCommunityAccess {
  community: Community;
  membership: CommunityMember | null;
  role: RosterRole;
}

/**
 * The caller's own roster row plus their effective role. A top-level
 * community reads the one row, the same query as before spaces existed; a
 * space reads its own row and the parent's in one `find`.
 */
async function loadEffectiveAccess(
  members: Repository<CommunityMember>,
  community: Pick<Community, 'id' | 'parentId'>,
  userId: string,
): Promise<{ membership: CommunityMember | null; role: RosterRole | null }> {
  if (!community.parentId) {
    const membership = await members.findOne({
      where: { communityId: community.id, userId },
    });
    return { membership, role: membership?.role ?? null };
  }
  const rows = await members.find({
    where: { communityId: In([community.id, community.parentId]), userId },
  });
  const membership =
    rows.find((row) => row.communityId === community.id) ?? null;
  const parentRow =
    rows.find((row) => row.communityId === community.parentId) ?? null;
  const role = resolveEffectiveRole({
    isSpace: true,
    ownRole: membership?.role ?? null,
    parentRole: parentRow?.role ?? null,
  });
  return { membership, role };
}

/**
 * The effective role `userId` holds in `community` (own roster row, or the
 * role inherited from parent staff on a space), or null when they hold none.
 * Same read the resolvers below make, for a service that needs the role of
 * somebody other than the caller (`CommunityBansService` reads the rank of the
 * member who placed a ban).
 */
export async function loadEffectiveCommunityRole(
  members: Repository<CommunityMember>,
  community: Pick<Community, 'id' | 'parentId'>,
  userId: string,
): Promise<RosterRole | null> {
  const { role } = await loadEffectiveAccess(members, community, userId);
  return role;
}

/**
 * SEC-41. The existence-oracle guard `loadMembershipOrRefuse` runs between
 * reading the caller's role and refusing them: a `private` community plus NO
 * effective role answers the same 404 an unknown slug produces, so a guessed
 * slug can no longer confirm that a private community is there. The
 * resolvers below get the same 404 from `enforceCommunityAct`, with the same
 * two limits: the test is "no role at all" (a plain member already
 * knows the community exists and keeps their 403), and only the `private`
 * tier is gated (a `request` or `invite` community is listed in discover).
 */
function assert404IfPrivateOutsider(
  community: Pick<Community, 'accessTier'>,
  role: RosterRole | null,
): void {
  if (role !== null) return;
  if (community.accessTier !== AccessTier.Private) return;
  throw communityRefusal('COMMUNITY_NOT_FOUND');
}

/**
 * Resolve the community for a staff WRITE (the `manageAsStaff` act) and
 * assert the caller holds a staff role on it (owner, co-owner or
 * moderator), own or inherited from parent staff on a space.
 *
 *  - 404 `COMMUNITY_NOT_FOUND` for an unknown slug, for a non-staff caller
 *    of a taken-down community (checked first, R3-09), and for a caller off
 *    the roster of a `private` community (SEC-41).
 *  - 403 `COMMUNITY_TAKEN_DOWN` for staff of a taken-down community (D3).
 *  - 403 `COMMUNITY_STAFF_ROLE_REQUIRED` for anyone else off the staff tier,
 *    a plain member and a caller off the roster alike (D4).
 *  - 409 `COMMUNITY_ARCHIVED` for staff of an archived community (D1).
 */
export async function resolveStaffCommunity(
  communities: Repository<Community>,
  members: Repository<CommunityMember>,
  slug: string,
  userId: string,
  contentModeration: Pick<ContentModerationService, 'stateFor'>,
): Promise<ResolvedCommunityAccess> {
  const community = await loadCommunityOr404(communities, slug);
  const { membership, role } = await loadEffectiveAccess(
    members,
    community,
    userId,
  );
  const actingRole = await enforceCommunityAct('manageAsStaff', {
    community,
    role,
    isTakenDown: communityTakedownProbe(contentModeration, community),
  });
  return { community, membership, role: actingRole };
}

/**
 * Resolve a live community for a staff READ (the `readAsStaff` act) and
 * assert the caller holds a staff role on it, own or inherited.
 *
 *  - 404 `COMMUNITY_NOT_FOUND` for an unknown or archived slug, for a
 *    non-staff caller of a taken-down community (checked first, R3-09), and
 *    for a caller off the roster of a `private` community (SEC-41).
 *  - 403 `COMMUNITY_STAFF_ROLE_REQUIRED` for anyone else off the staff tier.
 *
 * Staff keep reading a taken-down community, the board's rule.
 */
export async function resolveStaffCommunityForRead(
  communities: Repository<Community>,
  members: Repository<CommunityMember>,
  slug: string,
  userId: string,
  contentModeration: Pick<ContentModerationService, 'stateFor'>,
): Promise<ResolvedCommunityAccess> {
  const community = await loadActiveCommunityOr404(communities, slug);
  const { membership, role } = await loadEffectiveAccess(
    members,
    community,
    userId,
  );
  const actingRole = await enforceCommunityAct('readAsStaff', {
    community,
    role,
    isTakenDown: communityTakedownProbe(contentModeration, community),
  });
  return { community, membership, role: actingRole };
}

/**
 * Resolve the community and assert the caller is on its roster at any role.
 * The member-scoped READ tier: a private community's shelf is readable by
 * its own members and by nobody else, which is exactly what roster
 * membership already encodes (every access tier gates who can get onto that
 * roster in the first place). This is the one resolver in the pair that
 * admits an archived community (PRD-143 parity), so a member who watched
 * their community get archived keeps reading what this backs. Every write
 * stays on `resolveStaffCommunity` or another write gate, which answer an
 * archived community with 409 `COMMUNITY_ARCHIVED`.
 *
 * 404 for an unknown slug, and for a caller off the roster of a `private`
 * community (SEC-41). 403 for a caller off the roster of any other tier.
 *
 * Called directly only by `resolveMemberCommunityInterior` below, which adds
 * the takedown closure every real caller needs. Call that one for a member
 * read.
 */
export async function resolveMemberCommunity(
  communities: Repository<Community>,
  members: Repository<CommunityMember>,
  slug: string,
  userId: string,
): Promise<ResolvedCommunityAccess> {
  const community = await loadCommunityOr404(communities, slug);
  const { membership, role } = await loadEffectiveAccess(
    members,
    community,
    userId,
  );
  const actingRole = await enforceCommunityAct('readAsMember', {
    community,
    role,
  });
  return { community, membership, role: actingRole };
}

/**
 * `resolveMemberCommunity` plus the takedown closure posts, replies and the
 * roster already run through `assertCommunityInteriorReadable` (ENG-426): a
 * plain member of a community a moderator has hidden or removed gets the
 * same 404 here, on this member-scoped read tier. Staff (owner, co-owner or
 * moderator) keep reading it for moderation, the same exemption `getBySlug`
 * grants.
 *
 * `resolveMemberCommunity` above already requires a resolved role before
 * returning, so `assertCommunityInteriorReadable`'s archive branch never
 * trips here (it only fires for `viewerRole === null`). Archived-member
 * access stays unaffected; only the takedown branch does any work.
 *
 * Call this for a member read that must match the takedown closure
 * `getBySlug`/posts/replies/roster already apply.
 * `CommunityResourcesService.listBySlug` (the Library shelf) and
 * `CommunityOwnerReviewService.getState` are its two callers.
 */
export async function resolveMemberCommunityInterior(
  communities: Repository<Community>,
  members: Repository<CommunityMember>,
  contentModeration: Pick<ContentModerationService, 'stateFor'>,
  slug: string,
  userId: string,
): Promise<ResolvedCommunityAccess> {
  const resolved = await resolveMemberCommunity(
    communities,
    members,
    slug,
    userId,
  );
  await assertCommunityInteriorReadable({
    community: resolved.community,
    viewerRole: resolved.role,
    communities,
    contentModeration,
  });
  return resolved;
}

/**
 * The owner-level roles: the community's owner and its co-owners. Tier 2
 * (the governance gate) of the permission model described on
 * `CommunitiesService.isStaffRole`, narrower than `COMMUNITY_STAFF_ROLES`
 * because it leaves moderators out on purpose.
 */
export const COMMUNITY_OWNER_LEVEL_ROLES: readonly RosterRole[] =
  ROSTER_TIER_ROLES.ownerLevel;

export function isCommunityOwnerLevelRole(role: RosterRole): boolean {
  return isRoleInTier(role, 'ownerLevel');
}

/**
 * Resolve a community and assert the caller holds an owner-level role on it
 * (owner or co-owner), own or inherited from parent staff on a space.
 * Tier 2 (the governance gate) of the permission model in
 * `CommunitiesService.isStaffRole`'s comment, used where moderators are
 * deliberately excluded (the giving section).
 *
 *  - 404 `COMMUNITY_NOT_FOUND` for an unknown slug, for a non-staff caller
 *    of a taken-down community (checked first, R3-09), and for a caller off
 *    the roster of a `private` community, whose existence stays the secret.
 *  - 403 `COMMUNITY_TAKEN_DOWN` for staff of a taken-down community (D3).
 *  - 403 `COMMUNITY_ROSTER_MEMBERSHIP_REQUIRED` for a caller off the roster
 *    of any other tier, and 403 `COMMUNITY_OWNER_LEVEL_REQUIRED` for a
 *    moderator or plain member. On a taken-down community every caller
 *    hears the takedown answer first (404 or 403 above), so a moderator
 *    never reaches this refusal there.
 *  - 409 `COMMUNITY_ARCHIVED` for an owner or co-owner of an archived
 *    community (D1).
 */
export async function resolveOwnerLevelCommunity(
  communities: Repository<Community>,
  members: Repository<CommunityMember>,
  slug: string,
  userId: string,
  contentModeration: Pick<ContentModerationService, 'stateFor'>,
): Promise<ResolvedCommunityAccess> {
  const community = await loadCommunityOr404(communities, slug);
  const { membership, role } = await loadEffectiveAccess(
    members,
    community,
    userId,
  );
  const actingRole = await enforceCommunityAct('governAsOwnerLevel', {
    community,
    role,
    isTakenDown: communityTakedownProbe(contentModeration, community),
  });
  return { community, membership, role: actingRole };
}
