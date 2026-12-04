import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Not, Repository } from 'typeorm';
import { toImageUrlByReference } from '../common/image-url';
import { communityAvatarPhotoReference } from '../storage/public-media-reference';
import { ContentModerationService } from '../content-moderation/content-moderation.service';
import {
  ROSTER_TIER_ROLES,
  enforceCommunityAct,
  isRoleInTier,
} from './community-act-gate';
import { assertCommunityInteriorReadable } from './community-read-gate';
import { communityRefusal } from './community-refusals';
import { communityTakedownProbe } from './community-staff-access';
import {
  CommunityMember,
  RosterRole,
} from './entities/community-member.entity';
import { CommunityPostReply } from './entities/community-post-reply.entity';
import { CommunityPost } from './entities/community-post.entity';
import { AccessTier, Community } from './entities/community.entity';
import { resolveEffectiveRole } from './subcommunity-rules';

// Loose enough to guard a uuid-typed lookup from a Postgres "invalid input
// syntax for type uuid" error when a non-post/reply id (a slug, a member id,
// ...) is checked against a `uuid` column — mirrors
// `CommunityAutoFreezeService`/`CommunityPostsService`'s own copy of this
// pattern (report `subjectId` is a varchar carrying anything).
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A community's display fields plus what the private-naming rule and the
 * effective-role lookup need: its tier and its parent. Returned by
 * `tierRefsByIds`.
 */
export interface CommunityTierRef {
  id: string;
  parentId: string | null;
  slug: string;
  name: string;
  accessTier: AccessTier;
  /** Resolved through `toImageUrl`, like `hostingRefById`'s avatar. */
  avatarImageUrl: string | null;
}

/**
 * Shared "resolve a community by slug, then assert the caller is on its
 * roster" step, reused by feature modules (events, forum threads, ...) that
 * need this exact check without importing the whole `CommunitiesModule` or
 * duplicating `CommunityPostsService`'s own private `loadCommunityOr404` /
 * `assertMember` pair. Kept read-only and dependency-light on purpose: this
 * module only registers `Community`/`CommunityMember`/`CommunityPost`/
 * `CommunityPostReply` via `TypeOrmModule.forFeature`.
 */
@Injectable()
export class CommunityMembershipService {
  constructor(
    @InjectRepository(Community)
    private readonly communities: Repository<Community>,
    @InjectRepository(CommunityMember)
    private readonly members: Repository<CommunityMember>,
    @InjectRepository(CommunityPost)
    private readonly posts: Repository<CommunityPost>,
    @InjectRepository(CommunityPostReply)
    private readonly replies: Repository<CommunityPostReply>,
    private readonly contentModeration: ContentModerationService,
  ) {}

  /**
   * Resolve a community by slug and assert the given user is on its roster.
   * A missing or archived community 404s (existence isn't leaked); a
   * resolved-but-non-member caller gets a 403, except on a `private`
   * community, where it gets the same 404 (SEC-41, the act gate's private
   * outsider check). Returns the community's id for the caller to scope its
   * own write with.
   */
  async assertMemberBySlug(slug: string, userId: string): Promise<string> {
    const community = await this.communities.findOne({
      where: { slug, archivedAt: IsNull() },
    });
    if (!community) {
      throw communityRefusal('COMMUNITY_NOT_FOUND');
    }
    const role = await this.effectiveRole(community, userId);
    await enforceCommunityAct('actAsMember', { community, role });
    return community.id;
  }

  /**
   * Resolve a community by slug and assert the given user is on its roster,
   * the same shape as `assertMemberBySlug` minus the `archivedAt: IsNull()`
   * filter (PRD-412). READ-ONLY callers only: a member of a community that
   * gets archived keeps reading material that was already theirs (the
   * community pulse's gatherings/threads/opportunities lanes are the first
   * caller). Write paths do not use this method. Staff, board and forum
   * writes go through the act gate (`enforceCommunityAct`), which answers an
   * archived community 409 `COMMUNITY_ARCHIVED` (D1). `assertMemberBySlug`
   * stays for the member-tier calls that load the community live (joins,
   * card programs, creator drafts) and 404s an archived one.
   *
   * ENG-426 follow-up: also runs the takedown closure
   * `assertCommunityInteriorReadable` applies to posts, replies and the
   * roster, so a plain member of a community a moderator has hidden or
   * removed gets the same 404 here that `getBySlug` and the community's own
   * board already answer with; the community's own staff keep reading it.
   * Archived-member access stays unaffected: the archive branch inside
   * `assertCommunityInteriorReadable` only fires for `viewerRole === null`,
   * and a member always resolves a role.
   */
  async assertMemberForReadBySlug(
    slug: string,
    userId: string,
  ): Promise<string> {
    const community = await this.communities.findOne({ where: { slug } });
    if (!community) {
      throw communityRefusal('COMMUNITY_NOT_FOUND');
    }
    const role = await this.effectiveRole(community, userId);
    await assertCommunityInteriorReadable({
      community,
      viewerRole: role,
      communities: this.communities,
      contentModeration: this.contentModeration,
    });
    await enforceCommunityAct('readAsMember', { community, role });
    return community.id;
  }

  /**
   * Resolve a community by slug and assert the given user holds a staff role
   * in it: owner, co-owner or moderator, the act gate's `staff` tier (the
   * `speakForCommunity` act). For staff WRITES from other features: events,
   * volunteering's `communitySlug` link, membership card writes, space
   * creation. Attributing something to a community needs standing to speak
   * for it, and a co-owner holds that standing by design.
   *
   *  - 404 `COMMUNITY_NOT_FOUND` for an unknown slug, for a non-staff caller
   *    of a taken-down community (checked first, R3-09), and for a caller off
   *    the roster of a `private` community (SEC-41).
   *  - 403 `COMMUNITY_TAKEN_DOWN` for staff of a taken-down community (D3).
   *  - 403 `COMMUNITY_STAFF_ROLE_REQUIRED` for a plain member and for a
   *    caller off the roster of any other tier (D4).
   *  - 409 `COMMUNITY_ARCHIVED` for staff of an archived community (D1).
   *
   * A plain `Member` of a `private` community keeps its 403: the act gate's
   * private 404 fires only for a caller with no role at all, and somebody
   * already on the roster knows the community is there.
   */
  async assertOwnerOrModBySlug(slug: string, userId: string): Promise<string> {
    const community = await this.communities.findOne({ where: { slug } });
    if (!community) {
      throw communityRefusal('COMMUNITY_NOT_FOUND');
    }
    const role = await this.effectiveRole(community, userId);
    await enforceCommunityAct('speakForCommunity', {
      community,
      role,
      isTakenDown: communityTakedownProbe(this.contentModeration, community),
    });
    return community.id;
  }

  /**
   * Resolve a live community by slug and assert the given user holds a staff
   * role in it, for a staff READ from another feature (insights, space
   * request status, the card holder list, card scan counts): the
   * `readAsStaff` act.
   *
   *  - 404 `COMMUNITY_NOT_FOUND` for an unknown or archived slug, for a
   *    non-staff caller of a taken-down community (checked first, R3-09), and
   *    for a caller off the roster of a `private` community (SEC-41).
   *  - 403 `COMMUNITY_STAFF_ROLE_REQUIRED` for anyone else off the staff
   *    tier.
   *
   * Staff keep reading a taken-down community, the board's rule.
   */
  async assertStaffForReadBySlug(
    slug: string,
    userId: string,
  ): Promise<string> {
    const community = await this.communities.findOne({
      where: { slug, archivedAt: IsNull() },
    });
    if (!community) {
      throw communityRefusal('COMMUNITY_NOT_FOUND');
    }
    const role = await this.effectiveRole(community, userId);
    await enforceCommunityAct('readAsStaff', {
      community,
      role,
      isTakenDown: communityTakedownProbe(this.contentModeration, community),
    });
    return community.id;
  }

  /**
   * Resolve a community by slug and assert the given user may open a new
   * forum thread in it (the `contributeToForum` act). Returns the
   * community's id.
   *
   *  - 404 `COMMUNITY_NOT_FOUND` for an unknown slug, for a non-staff caller
   *    of a taken-down community, and for a caller off the roster of a
   *    `private` community (SEC-41).
   *  - 403 `COMMUNITY_ROSTER_MEMBERSHIP_REQUIRED` for a caller off the
   *    roster of any other tier.
   *  - 409 `COMMUNITY_ARCHIVED` for an archived community (D1).
   *  - 403 `COMMUNITY_UNDER_REVIEW_FROZEN` for a non-staff member of a
   *    frozen community (D2); staff pass.
   */
  async assertForumContributorBySlug(
    slug: string,
    userId: string,
  ): Promise<string> {
    const community = await this.communities.findOne({ where: { slug } });
    if (!community) {
      throw communityRefusal('COMMUNITY_NOT_FOUND');
    }
    await this.assertForumContributor(community, userId);
    return community.id;
  }

  /**
   * The act check of `assertForumContributorBySlug`, on a community the
   * caller already loaded. Its only caller is that method (thread create);
   * the forum reply path (`assertCanReplyInThread` in
   * `forum-threads.service.ts`) runs its own checks. Returns the caller's
   * effective role; refuses with the same codes.
   */
  async assertForumContributor(
    community: Pick<
      Community,
      'id' | 'parentId' | 'slug' | 'accessTier' | 'archivedAt' | 'frozenAt'
    >,
    userId: string,
  ): Promise<RosterRole> {
    const role = await this.effectiveRole(community, userId);
    return enforceCommunityAct('contributeToForum', {
      community,
      role,
      isTakenDown: communityTakedownProbe(this.contentModeration, community),
    });
  }

  /**
   * Plain boolean roster check by community id (no slug resolution, no throw)
   * — backs `EventVisibility.Community`'s tier check
   * (`EventAudienceGateService.assertViewable`, shared by
   * `EventsService.assertCanView` and `RsvpService`'s RSVP gate), which
   * already has the event's `communityId` and just needs "is this viewer on
   * the roster?".
   */
  async isMember(communityId: string, userId: string): Promise<boolean> {
    const role = await this.effectiveRoleById(communityId, userId);
    return role !== null;
  }

  /**
   * Plain boolean owner-or-mod roster check by community id (no slug
   * resolution, no throw) — mirrors `isMember`'s shape but for the
   * owner-or-mod tier. Backs moderation's community-mod dismiss carve-out
   * (`ModerationService.actOnReport`): a caller that already resolved a
   * report's community id via `communityIdForPost`/`communityIdForReply` just
   * needs a boolean, not a 403.
   */
  async isOwnerOrMod(communityId: string, userId: string): Promise<boolean> {
    const role = await this.effectiveRoleById(communityId, userId);
    return isRoleInTier(role, 'staff');
  }

  /**
   * Whether the caller is on the staff tier of a community that is not taken
   * down: the boolean form of D3 for staff checks that cannot throw (the
   * volunteering applicant decisions). Loads the community by id with
   * archived rows included, and answers false for an unknown id, for a
   * caller whose effective role is below the staff tier or absent, and for a
   * community a QueerPulse moderator hid or removed. It does not look at
   * `archivedAt`: the caller keeps its own archived rule.
   */
  async isStaffOfStandingCommunity(
    communityId: string,
    userId: string,
  ): Promise<boolean> {
    const community = await this.communities.findOne({
      where: { id: communityId },
      select: { id: true, parentId: true, slug: true },
    });
    if (!community) return false;
    const role = await this.effectiveRole(community, userId);
    if (!isRoleInTier(role, 'staff')) return false;
    return !(await communityTakedownProbe(this.contentModeration, community)());
  }

  /**
   * The caller's effective role in one community (see `resolveEffectiveRole`
   * in `./subcommunity-rules`): their own roster role at top level; inside a
   * space, nothing without a parent roster row, otherwise the higher of their
   * own space role and the one inherited from parent staff.
   */
  async effectiveRole(
    community: Pick<Community, 'id' | 'parentId'>,
    userId: string,
  ): Promise<RosterRole | null> {
    const roles = await this.effectiveRolesFor([community], userId);
    return roles.get(community.id) ?? null;
  }

  /**
   * Batched `effectiveRole`: one roster query over every community id plus
   * every parent id. Communities where the caller holds no effective role are
   * absent from the map.
   */
  async effectiveRolesFor(
    communities: Pick<Community, 'id' | 'parentId'>[],
    userId: string,
  ): Promise<Map<string, RosterRole>> {
    const { rolesByCommunityId } = await this.effectiveRolesAndOwnRowsFor(
      communities,
      userId,
    );
    return rolesByCommunityId;
  }

  /**
   * `effectiveRolesFor` plus the ids among `communities` where the caller
   * holds their OWN roster row, from the same single query. The own-row set
   * backs the "joined" flags, which must not read as true off an inherited
   * role (parent staff hold no space row).
   */
  async effectiveRolesAndOwnRowsFor(
    communities: Pick<Community, 'id' | 'parentId'>[],
    userId: string,
  ): Promise<{
    rolesByCommunityId: Map<string, RosterRole>;
    ownRosterCommunityIds: Set<string>;
  }> {
    if (!communities.length) {
      return {
        rolesByCommunityId: new Map(),
        ownRosterCommunityIds: new Set(),
      };
    }
    const lookupIds = new Set<string>();
    for (const community of communities) {
      lookupIds.add(community.id);
      if (community.parentId) lookupIds.add(community.parentId);
    }
    const rows = await this.members.find({
      where: { communityId: In([...lookupIds]), userId },
      select: { communityId: true, role: true },
    });
    const ownRoleById = new Map(rows.map((row) => [row.communityId, row.role]));
    const rolesByCommunityId = new Map<string, RosterRole>();
    const ownRosterCommunityIds = new Set<string>();
    for (const community of communities) {
      if (ownRoleById.has(community.id)) {
        ownRosterCommunityIds.add(community.id);
      }
      const role = resolveEffectiveRole({
        isSpace: community.parentId !== null,
        ownRole: ownRoleById.get(community.id) ?? null,
        parentRole: community.parentId
          ? (ownRoleById.get(community.parentId) ?? null)
          : null,
      });
      if (role !== null) rolesByCommunityId.set(community.id, role);
    }
    return { rolesByCommunityId, ownRosterCommunityIds };
  }

  /**
   * Whether a community id names a space (a row with a parent). The features
   * a space leaves out in v1 (volunteering attribution, membership cards)
   * refuse one with this. An unknown id answers false.
   */
  async isSubcommunity(communityId: string): Promise<boolean> {
    return this.communities.exists({
      where: { id: communityId, parentId: Not(IsNull()) },
    });
  }

  /** `effectiveRole` for callers holding only an id; unknown id is null. */
  private async effectiveRoleById(
    communityId: string,
    userId: string,
  ): Promise<RosterRole | null> {
    const community = await this.communities.findOne({
      where: { id: communityId },
      select: { id: true, parentId: true },
    });
    if (!community) return null;
    return this.effectiveRole(community, userId);
  }

  /**
   * Resolve a community post's owning community id, or `null` for a flat
   * (non-community) post or an id that can't be a post at all. Mirrors
   * `CommunityAutoFreezeService.communityForPostId`'s uuid-guard + lookup, for
   * callers outside `CommunitiesModule` that need "which community owns this
   * post" without pulling in `CommunityPostsService`. A garbage id (e.g. a
   * report's `subjectId` when the report isn't actually about a post) must
   * not 500 a uuid-typed lookup, so it's filtered before any query.
   */
  async communityIdForPost(postId: string): Promise<string | null> {
    if (!UUID_RE.test(postId)) return null;
    const post = await this.posts.findOne({
      where: { id: postId },
      select: { communityId: true },
    });
    return post?.communityId ?? null;
  }

  /**
   * Resolve a community reply's owning community id via its parent post.
   * Same uuid-guard + null-soft shape as `communityIdForPost`.
   */
  async communityIdForReply(replyId: string): Promise<string | null> {
    if (!UUID_RE.test(replyId)) return null;
    const reply = await this.replies.findOne({
      where: { id: replyId },
      select: { postId: true },
    });
    return reply ? this.communityIdForPost(reply.postId) : null;
  }

  /**
   * The author of a community post, or `null` for an unknown id, an id that
   * can't be a post at all, or a post whose author erased their account
   * (`author_id` is `SET NULL` on erasure).
   *
   * Backs moderation's conflict-of-interest check on the community-mod
   * `dismiss` carve-out (`ModerationService.assertCanActOnReport`): a
   * community moderator must not be able to close a report filed about their
   * OWN post (BE-COM-03). Same uuid-guard + null-soft shape as
   * `communityIdForPost`, so a garbage `subjectId` can't 500 a uuid lookup.
   */
  async authorIdForPost(postId: string): Promise<string | null> {
    if (!UUID_RE.test(postId)) return null;
    const post = await this.posts.findOne({
      where: { id: postId },
      select: { authorId: true },
    });
    return post?.authorId ?? null;
  }

  /** Author of a community reply. Same contract as `authorIdForPost`. */
  async authorIdForReply(replyId: string): Promise<string | null> {
    if (!UUID_RE.test(replyId)) return null;
    const reply = await this.replies.findOne({
      where: { id: replyId },
      select: { authorId: true },
    });
    return reply?.authorId ?? null;
  }

  /**
   * Every community id the given user is on the roster of: their own roster
   * rows only, read through the indexed `IDX_community_members_user_id`
   * lookup. Spaces reached through parent staff standing are left out, so
   * gathering visibility reads `effectiveCommunityIdsForUser`.
   *
   * A space id is kept only when the parent's id is in the set too: a space
   * row left behind after the caller left the parent grants nothing.
   */
  async communityIdsForUser(userId: string): Promise<string[]> {
    const memberships = await this.members.find({
      where: { userId },
      select: { communityId: true },
    });
    const rosterIds = memberships.map((membership) => membership.communityId);
    if (!rosterIds.length) return rosterIds;
    // The full roster is in hand, so a parent missing from it has no row and
    // the helper skips its roster query.
    const orphanedSpaceIds = await this.spaceIdsWithoutParentRow(
      rosterIds,
      new Set(rosterIds),
      userId,
      false,
    );
    return rosterIds.filter(
      (communityId) => !orphanedSpaceIds.has(communityId),
    );
  }

  /**
   * Every community id the given user holds an effective role in: the set
   * `isMember` answers true for, one community at a time. That is their own
   * top-level roster rows, each space row kept only under a parent row (as in
   * `communityIdsForUser`), plus every space under a parent whose role
   * inherits into spaces. Which parent roles inherit is decided by
   * `resolveEffectiveRole` in `./subcommunity-rules` (owner, co-owner and mod
   * today), called here per community so the two can never disagree.
   *
   * Backs the `community` tier of the batch gathering paths
   * (`EventAudienceGateService.filterViewable` and the `discoverable` audience
   * in `src/events/event-read-surfaces.ts`), so a tag, a saved list, the
   * pulse, browse and search admit exactly the
   * community-tier gatherings the detail page opens.
   *
   * Two queries, whatever the roster size: the user's roster rows with their
   * roles, then every community those rows name plus every space under them.
   */
  async effectiveCommunityIdsForUser(userId: string): Promise<string[]> {
    const memberships = await this.members.find({
      where: { userId },
      select: { communityId: true, role: true },
    });
    if (!memberships.length) return [];
    const ownRoleById = new Map(
      memberships.map((membership) => [
        membership.communityId,
        membership.role,
      ]),
    );
    const rosterIds = [...ownRoleById.keys()];
    const candidateCommunities = await this.communities.find({
      where: [{ id: In(rosterIds) }, { parentId: In(rosterIds) }],
      select: { id: true, parentId: true },
    });
    const effectiveIds = new Set<string>();
    for (const community of candidateCommunities) {
      const role = resolveEffectiveRole({
        isSpace: community.parentId !== null,
        ownRole: ownRoleById.get(community.id) ?? null,
        parentRole: community.parentId
          ? (ownRoleById.get(community.parentId) ?? null)
          : null,
      });
      if (role !== null) effectiveIds.add(community.id);
    }
    return [...effectiveIds];
  }

  /**
   * Every community id the given user holds STANDING in (owner, co-owner, or
   * mod), as opposed to `communityIdsForUser`'s full roster. Backs
   * volunteering's community co-manage tier
   * (`VolunteeringService.listMine` and the signups roster/decide guards):
   * an opportunity attributed to a community can only have been attributed
   * by someone with standing there (`resolveCommunityId` asserts it), so the
   * same tier is what may review its applicants.
   *
   * Parent staff inherit standing in every space under the parent, so those
   * space ids are included. A space's own staff whose parent roster row is
   * gone hold no effective role there, so that space id is dropped.
   */
  async ownerOrModCommunityIdsForUser(userId: string): Promise<string[]> {
    const memberships = await this.members.find({
      where: { userId, role: In([...ROSTER_TIER_ROLES.staff]) },
      select: { communityId: true },
    });
    const staffIds = memberships.map((membership) => membership.communityId);
    if (!staffIds.length) return staffIds;
    const staffIdSet = new Set(staffIds);
    const orphanedSpaceIds = await this.spaceIdsWithoutParentRow(
      staffIds,
      staffIdSet,
      userId,
      true,
    );
    const inheritedSpaces = await this.communities.find({
      where: { parentId: In(staffIds) },
      select: { id: true },
    });
    return [
      ...new Set([
        ...staffIds.filter((communityId) => !orphanedSpaceIds.has(communityId)),
        ...inheritedSpaces.map((space) => space.id),
      ]),
    ];
  }

  /**
   * Of `communityIds`, the spaces whose parent the user has no roster row
   * in. `knownParentIds` are ids already known to carry a row. With
   * `shouldQueryUnknownParents` false the caller vouches that the known set
   * is the user's whole roster, so no roster query runs.
   */
  private async spaceIdsWithoutParentRow(
    communityIds: string[],
    knownParentIds: Set<string>,
    userId: string,
    shouldQueryUnknownParents: boolean,
  ): Promise<Set<string>> {
    const rows = await this.communities.find({
      where: { id: In(communityIds) },
      select: { id: true, parentId: true },
    });
    const spaces = rows.filter(
      (community): community is typeof community & { parentId: string } =>
        community.parentId !== null,
    );
    const uncheckedParentIds = [
      ...new Set(
        spaces
          .map((space) => space.parentId)
          .filter((parentId) => !knownParentIds.has(parentId)),
      ),
    ];
    const parentIdsWithRow = new Set(knownParentIds);
    if (shouldQueryUnknownParents && uncheckedParentIds.length) {
      const parentRows = await this.members.find({
        where: { userId, communityId: In(uncheckedParentIds) },
        select: { communityId: true },
      });
      for (const parentRow of parentRows) {
        parentIdsWithRow.add(parentRow.communityId);
      }
    }
    return new Set(
      spaces
        .filter((space) => !parentIdsWithRow.has(space.parentId))
        .map((space) => space.id),
    );
  }

  /**
   * Resolve a community id straight to its slug — a plain display lookup, no
   * roster/archived check. Lets `EventsService.update` tell a re-sent
   * `communitySlug` (the community the gathering is already hosted with) from
   * a move to a different one, and backs forum and moderation slug lookups.
   * Returns `null` for an unknown id (shouldn't happen for a real
   * `event.communityId`, but this is a display convenience, not a guard, so
   * it fails soft rather than throwing).
   */
  async slugById(communityId: string): Promise<string | null> {
    const community = await this.communities.findOne({
      where: { id: communityId },
      select: { slug: true },
    });
    return community?.slug ?? null;
  }

  /**
   * The display fields of the community a gathering is hosted with
   * (`EventsService.buildDetail`'s `community`), or `null` for an unknown id.
   * `accessTier` rides along so the caller can withhold a `private` community
   * from a viewer outside it. Like `slugById`, a display convenience, not a
   * guard: the caller applies that rule. `avatarImageUrl` is already resolved
   * through `toImageUrl`, since this ref goes straight onto the wire.
   */
  async hostingRefById(communityId: string): Promise<{
    slug: string;
    name: string;
    accessTier: AccessTier;
    avatarImageUrl: string | null;
  } | null> {
    const community = await this.communities.findOne({
      where: { id: communityId },
      select: {
        slug: true,
        name: true,
        accessTier: true,
        avatarImageUrl: true,
      },
    });
    return community
      ? {
          slug: community.slug,
          name: community.name,
          accessTier: community.accessTier,
          // SEC-04: the avatar's key names its uploader; render by reference.
          avatarImageUrl: toImageUrlByReference(
            community.avatarImageUrl,
            communityAvatarPhotoReference(communityId),
          ),
        }
      : null;
  }

  /**
   * Batched `hostingRefById` for the guest communities of a gathering
   * (2026-10-08): one query for every id, keyed by id, with the parent id
   * riding along so the caller can hand the refs straight to
   * `effectiveRolesFor`. A display convenience, so no archived or roster
   * gate: the caller applies the private-community rule.
   */
  async tierRefsByIds(ids: string[]): Promise<Map<string, CommunityTierRef>> {
    const tierRefs = new Map<string, CommunityTierRef>();
    const uniqueIds = [...new Set(ids)];
    if (!uniqueIds.length) return tierRefs;
    const rows = await this.communities.find({
      where: { id: In(uniqueIds) },
      select: {
        id: true,
        parentId: true,
        slug: true,
        name: true,
        accessTier: true,
        avatarImageUrl: true,
      },
    });
    for (const row of rows) {
      tierRefs.set(row.id, {
        id: row.id,
        parentId: row.parentId,
        slug: row.slug,
        name: row.name,
        accessTier: row.accessTier,
        // SEC-04: the avatar's key names its uploader; render by reference.
        avatarImageUrl: toImageUrlByReference(
          row.avatarImageUrl,
          communityAvatarPhotoReference(row.id),
        ),
      });
    }
    return tierRefs;
  }

  /**
   * Batched community-id -> `{slug,name,avatarImageUrl}` ref lookup (mirrors
   * `PartnersService.refsByIds`'s shape) for feature modules (volunteering,
   * ...) resolving embedded community refs on a list/detail view in one
   * query instead of N+1. No archived/roster gate, same "display
   * convenience, not a guard" reasoning as `slugById`.
   *
   * `avatarImageUrl` is the raw stored value (a storage key or an https URL).
   * Callers that put it on the wire resolve it with `toImageUrl` at their
   * response boundary.
   */
  async refsByIds(
    ids: string[],
  ): Promise<
    Map<string, { slug: string; name: string; avatarImageUrl: string | null }>
  > {
    const map = new Map<
      string,
      { slug: string; name: string; avatarImageUrl: string | null }
    >();
    if (!ids.length) return map;

    const rows = await this.communities.find({
      where: { id: In(ids) },
      select: { id: true, slug: true, name: true, avatarImageUrl: true },
    });
    for (const row of rows) {
      map.set(row.id, {
        slug: row.slug,
        name: row.name,
        avatarImageUrl: row.avatarImageUrl,
      });
    }
    return map;
  }
}
