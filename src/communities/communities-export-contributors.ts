import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import {
  DataExportContribution,
  ExportContributor,
  isoOrNull,
} from '../account/data-export-contributor';
import { ReadingGroupProposal } from '../reading-group-proposals/entities/reading-group-proposal.entity';
import { CommunityInvite } from './entities/community-invite.entity';
import { CommunityJoinRequest } from './entities/community-join-request.entity';
import { CommunityMember } from './entities/community-member.entity';
import { CommunityOwnerReviewRequest } from './entities/community-owner-review-request.entity';
import { CommunityPostEdit } from './entities/community-post-edit.entity';
import { CommunityPostReaction } from './entities/community-post-reaction.entity';
import { CommunityPostReplyEdit } from './entities/community-post-reply-edit.entity';
import { CommunityPostReply } from './entities/community-post-reply.entity';
import { CommunityPost } from './entities/community-post.entity';
import { CommunityResource } from './entities/community-resource.entity';
import { CommunitySpaceRequest } from './entities/community-space-request.entity';
import { CommunityTagRequest } from './entities/community-tag-request.entity';
import { Community } from './entities/community.entity';

/**
 * `communities`: the communities this member OWNS, plus everything they wrote
 * inside any community.
 *
 * Communities they merely belong to are not exported here: a community is a
 * shared thing, and its roster, rules and purpose belong to the community as
 * a whole. What IS theirs is the community they run (they wrote its purpose,
 * its rules, its welcome message) and every post and reply they authored
 * anywhere.
 *
 * Soft-deleted posts are INCLUDED, carrying their `deletedAt`. `deleted_at`
 * here is a plain column with no `@DeleteDateColumn`, and a post can be
 * removed by a moderator as well as by its author, so dropping them would
 * quietly withhold the member's own words from them precisely in the case they
 * are most likely to want the record.
 */
@ExportContributor({ covers: [Community, CommunityPost, CommunityPostReply] })
export class CommunitiesExportContributor implements DataExportContribution {
  readonly category = 'communities';
  readonly archiveKey = 'communities';

  constructor(
    @InjectRepository(Community)
    private readonly communities: Repository<Community>,
    @InjectRepository(CommunityPost)
    private readonly communityPosts: Repository<CommunityPost>,
    @InjectRepository(CommunityPostReply)
    private readonly communityPostReplies: Repository<CommunityPostReply>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const [owned, posts, replies] = await Promise.all([
      this.communities.find({
        where: { ownerId: userId },
        order: { createdAt: 'ASC' },
      }),
      this.communityPosts.find({
        where: { authorId: userId },
        order: { createdAt: 'ASC' },
      }),
      this.communityPostReplies.find({
        where: { authorId: userId },
        order: { createdAt: 'ASC' },
      }),
    ]);
    return [
      ...owned.map((community) => ({
        type: 'ownedCommunity' as const,
        id: community.id,
        ref: community.ref,
        slug: community.slug,
        kind: community.kind,
        name: community.name,
        tagline: community.tagline,
        nowReading: community.nowReading,
        purpose: community.purpose,
        whoFor: community.whoFor,
        communityType: community.type,
        accessTier: community.accessTier,
        rules: community.rules,
        welcomeMessage: community.welcomeMessage,
        tags: community.tags,
        city: community.city,
        area: community.area,
        isOnline: community.isOnline,
        isPubliclyListed: community.isPubliclyListed,
        createdAt: community.createdAt.toISOString(),
        archivedAt: community.archivedAt
          ? community.archivedAt.toISOString()
          : null,
      })),
      ...posts.map((post) => ({
        type: 'post' as const,
        id: post.id,
        communityId: post.communityId,
        kind: post.kind,
        body: post.body,
        image: post.image,
        pinned: post.pinned,
        createdAt: post.createdAt.toISOString(),
        editedAt: post.editedAt ? post.editedAt.toISOString() : null,
        deletedAt: post.deletedAt ? post.deletedAt.toISOString() : null,
      })),
      ...replies.map((reply) => ({
        type: 'reply' as const,
        id: reply.id,
        postId: reply.postId,
        text: reply.text,
        createdAt: reply.createdAt.toISOString(),
        editedAt: reply.editedAt ? reply.editedAt.toISOString() : null,
        deletedAt: reply.deletedAt ? reply.deletedAt.toISOString() : null,
      })),
    ];
  }
}

/**
 * `communities` -> `communityMemberships`: every community the member
 * belongs to, with their role, their notification level, the rules revision
 * they accepted and when they joined. The roster itself is the community's
 * data and stays out; this is the member's own row on it.
 */
@ExportContributor({ covers: [CommunityMember] })
export class CommunityMembershipsExportContributor implements DataExportContribution {
  readonly category = 'communities';
  readonly archiveKey = 'communityMemberships';

  constructor(
    @InjectRepository(CommunityMember)
    private readonly communityMembers: Repository<CommunityMember>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const rows = await this.communityMembers.find({
      where: { userId },
      order: { joinedAt: 'ASC' },
    });
    return rows.map((membership) => ({
      id: membership.id,
      communityId: membership.communityId,
      role: membership.role,
      notificationLevel: membership.notificationLevel,
      rulesAcceptedAt: isoOrNull(membership.rulesAcceptedAt),
      rulesVersionAccepted: membership.rulesVersionAccepted,
      welcomeSeenAt: isoOrNull(membership.welcomeSeenAt),
      joinedAt: membership.joinedAt.toISOString(),
    }));
  }
}

/**
 * `communities` -> `communityActivity`: the member's reactions to community
 * posts, the community invites they sent and received (the other person by
 * id), the resources they added to a community, and the earlier versions of
 * their own posts and replies. As with `forumActivity`, an edit row travels
 * only when the member edited their own words, read through a join on the
 * post or reply author.
 */
@ExportContributor({
  covers: [
    CommunityPostReaction,
    CommunityInvite,
    CommunityResource,
    CommunityPostEdit,
    CommunityPostReplyEdit,
  ],
})
export class CommunityActivityExportContributor implements DataExportContribution {
  readonly category = 'communities';
  readonly archiveKey = 'communityActivity';

  constructor(
    @InjectRepository(CommunityPostReaction)
    private readonly postReactions: Repository<CommunityPostReaction>,
    @InjectRepository(CommunityInvite)
    private readonly communityInvites: Repository<CommunityInvite>,
    @InjectRepository(CommunityResource)
    private readonly communityResources: Repository<CommunityResource>,
    @InjectRepository(CommunityPostEdit)
    private readonly postEdits: Repository<CommunityPostEdit>,
    @InjectRepository(CommunityPostReplyEdit)
    private readonly replyEdits: Repository<CommunityPostReplyEdit>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const [reactions, invites, resources, postEdits, replyEdits] =
      await Promise.all([
        this.postReactions.find({
          where: { userId },
          order: { createdAt: 'ASC' },
        }),
        this.communityInvites.find({
          where: [{ invitedByUserId: userId }, { invitedUserId: userId }],
          order: { createdAt: 'ASC' },
        }),
        this.communityResources.find({
          where: { createdByUserId: userId },
          order: { createdAt: 'ASC' },
        }),
        this.postEdits
          .createQueryBuilder('edit')
          .innerJoin(CommunityPost, 'post', 'edit.postId = post.id')
          .where('edit.editorId = :userId', { userId })
          .andWhere('post.authorId = :userId', { userId })
          .orderBy('edit.createdAt', 'ASC')
          .getMany(),
        this.replyEdits
          .createQueryBuilder('edit')
          .innerJoin(CommunityPostReply, 'reply', 'edit.replyId = reply.id')
          .where('edit.editorId = :userId', { userId })
          .andWhere('reply.authorId = :userId', { userId })
          .orderBy('edit.createdAt', 'ASC')
          .getMany(),
      ]);
    return [
      ...reactions.map((reaction) => ({
        type: 'reaction' as const,
        postId: reaction.postId,
        key: reaction.key,
        createdAt: reaction.createdAt.toISOString(),
      })),
      ...invites.map((invite) => {
        const isSent = invite.invitedByUserId === userId;
        return {
          type: 'invite' as const,
          direction: isSent ? ('sent' as const) : ('received' as const),
          communityId: invite.communityId,
          counterpartyId: isSent
            ? invite.invitedUserId
            : invite.invitedByUserId,
          status: invite.status,
          createdAt: invite.createdAt.toISOString(),
          respondedAt: isoOrNull(invite.respondedAt),
          expiresAt: invite.expiresAt.toISOString(),
        };
      }),
      ...resources.map((resource) => ({
        type: 'resource' as const,
        id: resource.id,
        communityId: resource.communityId,
        title: resource.title,
        url: resource.url,
        note: resource.note,
        resourceKind: resource.kind,
        createdAt: resource.createdAt.toISOString(),
        updatedAt: resource.updatedAt.toISOString(),
      })),
      ...postEdits.map((edit) => ({
        type: 'postEdit' as const,
        id: edit.id,
        postId: edit.postId,
        previousBody: edit.previousBody,
        editedAt: edit.createdAt.toISOString(),
      })),
      ...replyEdits.map((edit) => ({
        type: 'replyEdit' as const,
        id: edit.id,
        replyId: edit.replyId,
        previousText: edit.previousText,
        editedAt: edit.createdAt.toISOString(),
      })),
    ];
  }
}

/**
 * `communities` -> `communityRequests`: what the member asked of a community
 * or of the platform team. Requests to join (with the reviewer's decline
 * reason, which exists to reach the applicant; the moderators' internal note
 * stays out), requests to switch spaces on, new tag requests, flags that an
 * owner has gone quiet, and reading group proposals.
 */
@ExportContributor({
  covers: [
    CommunityJoinRequest,
    CommunitySpaceRequest,
    CommunityTagRequest,
    CommunityOwnerReviewRequest,
    ReadingGroupProposal,
  ],
})
export class CommunityRequestsExportContributor implements DataExportContribution {
  readonly category = 'communities';
  readonly archiveKey = 'communityRequests';

  constructor(
    @InjectRepository(CommunityJoinRequest)
    private readonly joinRequests: Repository<CommunityJoinRequest>,
    @InjectRepository(CommunitySpaceRequest)
    private readonly spaceRequests: Repository<CommunitySpaceRequest>,
    @InjectRepository(CommunityTagRequest)
    private readonly tagRequests: Repository<CommunityTagRequest>,
    @InjectRepository(CommunityOwnerReviewRequest)
    private readonly ownerReviewRequests: Repository<CommunityOwnerReviewRequest>,
    @InjectRepository(ReadingGroupProposal)
    private readonly readingGroupProposals: Repository<ReadingGroupProposal>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const byCreatedAt = { order: { createdAt: 'ASC' as const } };
    const [joins, spaces, tags, ownerReviews, readingGroups] =
      await Promise.all([
        this.joinRequests.find({ where: { userId }, ...byCreatedAt }),
        this.spaceRequests.find({
          where: { requestedByUserId: userId },
          ...byCreatedAt,
        }),
        this.tagRequests.find({
          where: { requestedByUserId: userId },
          ...byCreatedAt,
        }),
        this.ownerReviewRequests.find({
          where: { requestedByUserId: userId },
          ...byCreatedAt,
        }),
        this.readingGroupProposals.find({
          where: { memberId: userId },
          ...byCreatedAt,
        }),
      ]);
    return [
      ...joins.map((request) => ({
        type: 'joinRequest' as const,
        id: request.id,
        communityId: request.communityId,
        note: request.note,
        involvement: request.involvement,
        status: request.status,
        declineKind: request.declineKind,
        declineReason: request.declineReason,
        reapplyAfter: isoOrNull(request.reapplyAfter),
        createdAt: request.createdAt.toISOString(),
      })),
      ...spaces.map((request) => ({
        type: 'spaceRequest' as const,
        id: request.id,
        communityId: request.communityId,
        note: request.note,
        status: request.status,
        declineReason: request.declineReason,
        createdAt: request.createdAt.toISOString(),
        decidedAt: isoOrNull(request.decidedAt),
      })),
      ...tags.map((request) => ({
        type: 'tagRequest' as const,
        id: request.id,
        communityId: request.communityId,
        label: request.label,
        note: request.note,
        status: request.status,
        createdAt: request.createdAt.toISOString(),
        resolvedAt: isoOrNull(request.resolvedAt),
      })),
      ...ownerReviews.map((request) => ({
        type: 'ownerReviewRequest' as const,
        id: request.id,
        communityId: request.communityId,
        reason: request.reason,
        status: request.status,
        createdAt: request.createdAt.toISOString(),
        resolvedAt: isoOrNull(request.resolvedAt),
      })),
      ...readingGroups.map((proposal) => ({
        type: 'readingGroupProposal' as const,
        id: proposal.id,
        clubName: proposal.clubName,
        book: proposal.book,
        why: proposal.why,
        format: proposal.format,
        maxPeople: proposal.maxPeople,
        status: proposal.status,
        createdCommunitySlug: proposal.createdCommunitySlug,
        createdAt: proposal.createdAt.toISOString(),
        decidedAt: isoOrNull(proposal.decidedAt),
      })),
    ];
  }
}

interface CommunityOwnershipOfferExportRow {
  id: string;
  community_id: string;
  community_slug: string;
  community_name: string;
  side: 'received' | 'sent';
  other_party_user_id: string | null;
  status: string;
  offered_at: Date;
  expires_at: Date;
  responded_at: Date | null;
}

/**
 * `communities` -> `communityOwnershipOffers` (PRD-514): every ownership
 * offer the member received or made, with where it stands. One row per offer
 * and side. The other party is named by account id only, matching how the
 * archive treats people who are not the member: the member's own record says
 * that an offer passed between them and someone, and the platform's display
 * profile of that person is theirs to export. Raw SQL through the
 * `DataSource`, so `AccountModule` needs no `forFeature` registration.
 */
@ExportContributor({ covers: ['community_ownership_offers'] })
export class CommunityOwnershipOffersExportContributor implements DataExportContribution {
  readonly category = 'communities';
  readonly archiveKey = 'communityOwnershipOffers';

  constructor(private readonly dataSource: DataSource) {}

  async buildContribution(userId: string): Promise<unknown> {
    const rows: CommunityOwnershipOfferExportRow[] =
      await this.dataSource.query(
        `SELECT "o"."id" AS "id",
              "c"."id" AS "community_id",
              "c"."slug" AS "community_slug",
              "c"."name" AS "community_name",
              CASE WHEN "o"."offeree_id" = $1 THEN 'received' ELSE 'sent' END AS "side",
              CASE WHEN "o"."offeree_id" = $1 THEN "o"."offered_by_user_id" ELSE "o"."offeree_id" END AS "other_party_user_id",
              "o"."status" AS "status",
              "o"."offered_at" AS "offered_at",
              "o"."expires_at" AS "expires_at",
              "o"."responded_at" AS "responded_at"
         FROM "community_ownership_offers" "o"
        INNER JOIN "communities" "c" ON "c"."id" = "o"."community_id"
        WHERE "o"."offeree_id" = $1 OR "o"."offered_by_user_id" = $1
        ORDER BY "o"."offered_at" ASC, "o"."id" ASC`,
        [userId],
      );
    return rows.map((row) => ({
      id: row.id,
      communityId: row.community_id,
      communitySlug: row.community_slug,
      communityName: row.community_name,
      side: row.side,
      otherPartyUserId: row.other_party_user_id,
      status: row.status,
      offeredAt: row.offered_at.toISOString(),
      expiresAt: row.expires_at.toISOString(),
      respondedAt: row.responded_at ? row.responded_at.toISOString() : null,
    }));
  }
}
