import { In, Repository } from 'typeorm';
import { COMMUNITY_MODERATION_SUBJECT_TYPE } from '../communities/community-read-gate';
import { isCommunityStaffRole } from '../communities/community-staff-access';
import {
  CommunityMember,
  RosterRole,
} from '../communities/entities/community-member.entity';
import {
  AccessTier,
  Community,
} from '../communities/entities/community.entity';
import { ContentModeration } from '../content-moderation/entities/content-moderation.entity';
import { ForumThread } from '../forum/entities/forum-thread.entity';
import { Block } from '../social/entities/block.entity';
import {
  effectiveCommunityRole,
  isThreadOpenToEveryMember,
} from './mention-notification.service';

/** The community fields the viewer gates below read. */
export type MentionGateCommunity = Pick<
  Community,
  'id' | 'slug' | 'accessTier' | 'parentId' | 'archivedAt'
>;

/** The thread fields the viewer gates below read. */
export type MentionGateThread = Pick<
  ForumThread,
  'communityId' | 'crossPosted' | 'authorId' | 'isAnonymous' | 'isOfficial'
>;

/**
 * What one read loaded for the community gates: the communities and their
 * space parents by id (a row missing here is gone), which of them a
 * moderator took down, and the viewer's own roster roles.
 */
export interface MentionCommunityGate {
  communityById: ReadonlyMap<string, MentionGateCommunity>;
  takenDownCommunityIds: ReadonlySet<string>;
  viewerRoleByCommunityId: ReadonlyMap<string, RosterRole>;
}

/**
 * The closures a community draws around its whole interior, in the order of
 * `assertCommunityInteriorReadable` (`communities/community-read-gate.ts`):
 * a moderator takedown leaves it to the community's effective staff (owner,
 * co-owner, mod; parent staff in a space), an archive leaves it to everyone
 * with an effective role, and a space whose parent is gone, archived or taken
 * down leaves it to everyone with an effective role in the space.
 */
function isCommunityInteriorOpen(
  community: MentionGateCommunity,
  viewerRole: RosterRole | null,
  gate: MentionCommunityGate,
): boolean {
  const isViewerCommunityStaff =
    viewerRole !== null && isCommunityStaffRole(viewerRole);
  if (gate.takenDownCommunityIds.has(community.id) && !isViewerCommunityStaff) {
    return false;
  }
  if (viewerRole !== null) return true;
  if (community.archivedAt) return false;
  if (community.parentId) {
    const parent = gate.communityById.get(community.parentId);
    const isParentClosed =
      !parent ||
      !!parent.archivedAt ||
      gate.takenDownCommunityIds.has(parent.id);
    if (isParentClosed) return false;
  }
  return true;
}

/**
 * SEC-169: may this viewer read the thread, by the community gate of the
 * thread page (`ForumThreadsService.isCommunityThreadHiddenFrom`) in its
 * order, for a viewer without the platform staff bypass?
 *
 * 1. A thread in no community is open to everyone.
 * 2. A community row that is gone closes the thread to everyone (ENG-745).
 * 3. A moderator takedown closes it to everyone but the community's
 *    effective staff (owner, co-owner, mod; parent staff in a space).
 * 4. An archive closes it to everyone with no effective role.
 * 5. A space whose parent is gone, archived or taken down closes to
 *    everyone with no effective role in the space.
 * 6. Past those closures a cross-posted thread is open to everyone
 *    (PRD-407); any other thread is open to its effective roster, and to
 *    everyone when it sits in a top-level public community
 *    (`isThreadOpenToEveryMember`). A public space stays with its roster,
 *    the mention fan-out's audience, a narrower one than the page draws.
 *
 * Steps 3 to 5 are the closures of `assertCommunityInteriorReadable`, read
 * from rows the caller loaded once for the whole batch.
 */
export function isCommunityThreadReadable(
  thread: Pick<ForumThread, 'communityId' | 'crossPosted'>,
  gate: MentionCommunityGate,
): boolean {
  if (!thread.communityId) return true;
  const community = gate.communityById.get(thread.communityId);
  if (!community) return false;
  const viewerRole = effectiveCommunityRole(
    community,
    gate.viewerRoleByCommunityId,
  );
  if (!isCommunityInteriorOpen(community, viewerRole, gate)) return false;
  if (thread.crossPosted) return true;
  return viewerRole !== null || isThreadOpenToEveryMember(thread, community);
}

/**
 * SEC-171: may this viewer read the community's name, by the gates of its own
 * page (`CommunitiesService.getBySlug`)? A `private` community names itself
 * to its effective roster alone, and the takedown, archive and parent
 * closures of `isCommunityInteriorOpen` apply on every tier. A `request` or
 * `invite` community keeps its name past those closures, since its page
 * answers a non-member with the gate card, which carries the name.
 *
 * Stricter than the page in one place: an invited non-member of a private
 * community reaches its gate card there, while here the name stays withheld,
 * so no invitation read is needed.
 */
export function isCommunityNameReadable(
  community: MentionGateCommunity,
  gate: MentionCommunityGate,
): boolean {
  const viewerRole = effectiveCommunityRole(
    community,
    gate.viewerRoleByCommunityId,
  );
  if (community.accessTier === AccessTier.Private && viewerRole === null) {
    return false;
  }
  return isCommunityInteriorOpen(community, viewerRole, gate);
}

/**
 * The member whose block either way closes this thread to a viewer, by the
 * author check of `ForumThreadsService.assertVisibleOr404`, or null when the
 * thread is not block-gated. An erased author (ENG-494) blocks nobody. The
 * hidden author of an anonymous, non-official thread is not checked either,
 * since a refusal there would confirm who wrote it. An official thread keeps
 * the check: its byline names the platform while `authorId` stays the
 * member who wrote it.
 */
export function threadAuthorBlockSubject(
  thread: Pick<ForumThread, 'authorId' | 'isAnonymous' | 'isOfficial'>,
): string | null {
  if (!thread.authorId) return null;
  if (thread.isAnonymous && !thread.isOfficial) return null;
  return thread.authorId;
}

/**
 * SEC-172: whether no block either way between the viewer and the thread's
 * block-gated author closes the thread (`threadAuthorBlockSubject`).
 * `blockedUserIds` holds the members blocked either way with the viewer.
 */
export function isThreadClearOfAuthorBlocks(
  thread: Pick<ForumThread, 'authorId' | 'isAnonymous' | 'isOfficial'>,
  blockedUserIds: ReadonlySet<string>,
): boolean {
  const authorId = threadAuthorBlockSubject(thread);
  return authorId === null || !blockedUserIds.has(authorId);
}

/** The repositories `loadMentionViewerGate` reads, one per lookup. */
export interface MentionViewerGateRepositories {
  communities: Pick<Repository<Community>, 'find'>;
  communityMembers: Pick<Repository<CommunityMember>, 'find'>;
  contentModeration: Pick<Repository<ContentModeration>, 'find'>;
  blocks: Pick<Repository<Block>, 'find'>;
}

/** What `loadMentionViewerGate` read for one viewer and one page. */
export interface MentionViewerGate {
  community: MentionCommunityGate;
  /** The block-gated thread authors blocked either way with the viewer. */
  blockedAuthorIds: ReadonlySet<string>;
}

/** The columns a community row needs for the gates and the inbox labels. */
export const MENTION_GATE_COMMUNITY_SELECT = {
  id: true,
  slug: true,
  name: true,
  kind: true,
  accessTier: true,
  archivedAt: true,
  parentId: true,
} as const;

function distinctStrings(values: Array<string | null | undefined>): string[] {
  return [
    ...new Set(
      values.filter((value): value is string => typeof value === 'string'),
    ),
  ];
}

/**
 * Everything the community and author gates need for one viewer over a page
 * of threads and communities, in batched reads and none per row: the
 * threads' communities not already among `communities`, then the space
 * parents not loaded yet, then the viewer's roster roles, the community
 * takedowns and the author blocks in parallel. Each read is skipped when it
 * has nothing to ask. The block read mirrors
 * `BlockFilterService.blockedUserIds` (both directions, the viewer never
 * blocked by themselves).
 */
export async function loadMentionViewerGate(
  viewerId: string,
  sources: {
    threads: MentionGateThread[];
    communities: MentionGateCommunity[];
  },
  repositories: MentionViewerGateRepositories,
): Promise<MentionViewerGate> {
  const communityById = new Map<string, MentionGateCommunity>(
    sources.communities.map((community) => [community.id, community]),
  );
  const missingThreadCommunityIds = distinctStrings(
    sources.threads.map((thread) => thread.communityId),
  ).filter((communityId) => !communityById.has(communityId));
  if (missingThreadCommunityIds.length) {
    const threadCommunities = await repositories.communities.find({
      where: { id: In(missingThreadCommunityIds) },
      select: MENTION_GATE_COMMUNITY_SELECT,
    });
    for (const community of threadCommunities) {
      communityById.set(community.id, community);
    }
  }
  const missingParentIds = distinctStrings(
    [...communityById.values()].map((community) => community.parentId),
  ).filter((parentId) => !communityById.has(parentId));
  if (missingParentIds.length) {
    const parents = await repositories.communities.find({
      where: { id: In(missingParentIds) },
      select: MENTION_GATE_COMMUNITY_SELECT,
    });
    for (const parent of parents) communityById.set(parent.id, parent);
  }

  const communities = [...communityById.values()];
  const authorIds = distinctStrings(
    sources.threads.map(threadAuthorBlockSubject),
  ).filter((authorId) => authorId !== viewerId);
  const [rosterRows, moderationRows, blockRows] = await Promise.all([
    communities.length
      ? repositories.communityMembers.find({
          where: {
            userId: viewerId,
            communityId: In(communities.map((community) => community.id)),
          },
          select: { communityId: true, role: true },
        })
      : Promise.resolve([] as CommunityMember[]),
    communities.length
      ? repositories.contentModeration.find({
          where: {
            subjectType: COMMUNITY_MODERATION_SUBJECT_TYPE,
            subjectId: In(communities.map((community) => community.slug)),
          },
          select: {
            subjectType: true,
            subjectId: true,
            hiddenAt: true,
            removedAt: true,
          },
        })
      : Promise.resolve([] as ContentModeration[]),
    authorIds.length
      ? repositories.blocks.find({
          where: [
            { blockerId: viewerId, blockedId: In(authorIds) },
            { blockedId: viewerId, blockerId: In(authorIds) },
          ],
          select: { blockerId: true, blockedId: true },
        })
      : Promise.resolve([] as Block[]),
  ]);

  const takenDownSlugs = new Set(
    moderationRows
      .filter(
        (row) =>
          row.subjectType === COMMUNITY_MODERATION_SUBJECT_TYPE &&
          (!!row.hiddenAt || !!row.removedAt),
      )
      .map((row) => row.subjectId),
  );
  return {
    community: {
      communityById,
      takenDownCommunityIds: new Set(
        communities
          .filter((community) => takenDownSlugs.has(community.slug))
          .map((community) => community.id),
      ),
      viewerRoleByCommunityId: new Map(
        rosterRows.map((row) => [row.communityId, row.role]),
      ),
    },
    blockedAuthorIds: new Set(
      blockRows.map((row) =>
        row.blockerId === viewerId ? row.blockedId : row.blockerId,
      ),
    ),
  };
}
