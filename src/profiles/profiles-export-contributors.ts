import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  DataExportContribution,
  ExportContributor,
  isoOrNull,
} from '../account/data-export-contributor';
import { Ambassador } from '../ambassadors/entities/ambassador.entity';
import { MediaCrop } from '../media-crops/entities/media-crop.entity';
import { BoardPostResponse } from './entities/board-post-response.entity';
import { BoardPost } from './entities/board-post.entity';
import { GroupMembership } from './entities/group-membership.entity';
import { ProfileFeaturedCommunity } from './entities/profile-featured-community.entity';
import { ProfileLastActive } from './entities/profile-last-active.entity';
import { ProfileNowHistory } from './entities/profile-now-history.entity';
import { Shaping } from './entities/shaping.entity';
import { Skill } from './entities/skill.entity';
import { SocialLink } from './entities/social-link.entity';
import { WorkItem } from './entities/work-item.entity';

/**
 * `profile` -> `profileSections`: the profile sections kept outside the
 * `profiles` row. Skills, social links, work items, the "what shaped me"
 * entries, featured communities, profile groups, the crops the member chose
 * for their images, their ambassador role and their last-active signal with
 * its hide switch.
 *
 * The ambassador row travels as its focus area and dates. The grant and
 * revoke reasons are notes staff wrote for themselves.
 */
@ExportContributor({
  covers: [
    Skill,
    SocialLink,
    WorkItem,
    Shaping,
    ProfileFeaturedCommunity,
    GroupMembership,
    MediaCrop,
    Ambassador,
    ProfileLastActive,
  ],
})
export class ProfileSectionsExportContributor implements DataExportContribution {
  readonly category = 'profile';
  readonly archiveKey = 'profileSections';

  constructor(
    @InjectRepository(Skill)
    private readonly skills: Repository<Skill>,
    @InjectRepository(SocialLink)
    private readonly socialLinks: Repository<SocialLink>,
    @InjectRepository(WorkItem)
    private readonly workItems: Repository<WorkItem>,
    @InjectRepository(Shaping)
    private readonly shapings: Repository<Shaping>,
    @InjectRepository(ProfileFeaturedCommunity)
    private readonly featuredCommunities: Repository<ProfileFeaturedCommunity>,
    @InjectRepository(GroupMembership)
    private readonly groupMemberships: Repository<GroupMembership>,
    @InjectRepository(MediaCrop)
    private readonly mediaCrops: Repository<MediaCrop>,
    @InjectRepository(Ambassador)
    private readonly ambassadors: Repository<Ambassador>,
    @InjectRepository(ProfileLastActive)
    private readonly lastActive: Repository<ProfileLastActive>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const byCreatedAt = { order: { createdAt: 'ASC' as const } };
    const [
      skills,
      socialLinks,
      workItems,
      shapings,
      featuredCommunities,
      groups,
      crops,
      ambassadorRoles,
      lastActive,
    ] = await Promise.all([
      this.skills.find({ where: { userId }, ...byCreatedAt }),
      this.socialLinks.find({ where: { userId }, ...byCreatedAt }),
      this.workItems.find({ where: { userId }, ...byCreatedAt }),
      this.shapings.find({ where: { userId }, ...byCreatedAt }),
      this.featuredCommunities.find({ where: { userId }, ...byCreatedAt }),
      this.groupMemberships.find({ where: { userId }, ...byCreatedAt }),
      this.mediaCrops.find({ where: { ownerId: userId }, ...byCreatedAt }),
      this.ambassadors.find({
        where: { userId },
        order: { grantedAt: 'ASC' },
      }),
      this.lastActive.findOne({ where: { userId } }),
    ]);
    return [
      ...skills.map((skill) => ({
        type: 'skill' as const,
        id: skill.id,
        name: skill.name,
        meta: skill.meta,
        position: skill.position,
        createdAt: skill.createdAt.toISOString(),
      })),
      ...socialLinks.map((link) => ({
        type: 'socialLink' as const,
        id: link.id,
        platform: link.platform,
        urlOrHandle: link.urlOrHandle,
        position: link.position,
        createdAt: link.createdAt.toISOString(),
      })),
      ...workItems.map((item) => ({
        type: 'workItem' as const,
        id: item.id,
        workCategory: item.category,
        title: item.title,
        year: item.year,
        imageUrl: item.imageUrl,
        links: item.links,
        position: item.position,
        createdAt: item.createdAt.toISOString(),
      })),
      ...shapings.map((shaping) => ({
        type: 'shaping' as const,
        id: shaping.id,
        shapingKind: shaping.kind,
        title: shaping.title,
        note: shaping.note,
        createdAt: shaping.createdAt.toISOString(),
      })),
      ...featuredCommunities.map((featured) => ({
        type: 'featuredCommunity' as const,
        id: featured.id,
        communityId: featured.communityId,
        position: featured.position,
        createdAt: featured.createdAt.toISOString(),
      })),
      ...groups.map((membership) => ({
        type: 'group' as const,
        id: membership.id,
        groupId: membership.groupId,
        role: membership.role,
        createdAt: membership.createdAt.toISOString(),
      })),
      ...crops.map((crop) => ({
        type: 'imageCrop' as const,
        storageKey: crop.storageKey,
        crop: crop.crop,
        createdAt: crop.createdAt.toISOString(),
        updatedAt: crop.updatedAt.toISOString(),
      })),
      ...ambassadorRoles.map((ambassador) => ({
        type: 'ambassadorRole' as const,
        id: ambassador.id,
        focusArea: ambassador.focusArea,
        grantedAt: ambassador.grantedAt.toISOString(),
        revokedAt: isoOrNull(ambassador.revokedAt),
      })),
      ...(lastActive
        ? [
            {
              type: 'lastActive' as const,
              lastActiveMonth: lastActive.lastActiveMonth,
              isHidden: lastActive.isHidden,
            },
          ]
        : []),
    ];
  }
}

/**
 * `profile` -> `board`: the asks and offers the member pinned to their
 * profile board, and the responses they left on other members' boards. A
 * response somebody else left on this member's board stays in that person's
 * archive.
 */
@ExportContributor({ covers: [BoardPost, BoardPostResponse] })
export class BoardExportContributor implements DataExportContribution {
  readonly category = 'profile';
  readonly archiveKey = 'board';

  constructor(
    @InjectRepository(BoardPost)
    private readonly boardPosts: Repository<BoardPost>,
    @InjectRepository(BoardPostResponse)
    private readonly boardResponses: Repository<BoardPostResponse>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const [posts, responses] = await Promise.all([
      this.boardPosts.find({ where: { userId }, order: { createdAt: 'ASC' } }),
      this.boardResponses.find({
        where: { responderId: userId },
        order: { createdAt: 'ASC' },
      }),
    ]);
    return [
      ...posts.map((post) => ({
        type: 'post' as const,
        id: post.id,
        boardKind: post.kind,
        title: post.title,
        slug: post.slug,
        status: post.status,
        tags: post.tags,
        closedNote: post.closedNote,
        closedAt: isoOrNull(post.closedAt),
        expiresAt: post.expiresAt.toISOString(),
        renewedAt: isoOrNull(post.renewedAt),
        renewCount: post.renewCount,
        createdAt: post.createdAt.toISOString(),
      })),
      ...responses.map((response) => ({
        type: 'response' as const,
        id: response.id,
        postId: response.postId,
        responseKind: response.kind,
        note: response.note,
        createdAt: response.createdAt.toISOString(),
      })),
    ];
  }
}

/**
 * `nowHistory`: the retired "Now" statuses behind the profile card
 * (`profile_now_history`). `AccountExportService.buildProfile` already ships
 * the CURRENT status as `profile.now`, but the rows this member replaced it
 * with are their own personal data too, and owner-only by construction (see
 * the entity's docstring: no endpoint returns these to anyone but the member
 * they belong to). They used to be missing from the archive entirely, with no
 * other key carrying them.
 */
@ExportContributor({ covers: [ProfileNowHistory] })
export class ProfileNowHistoryExportContributor implements DataExportContribution {
  readonly category = 'nowHistory';
  readonly archiveKey = 'nowHistory';

  constructor(
    @InjectRepository(ProfileNowHistory)
    private readonly nowHistory: Repository<ProfileNowHistory>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const rows = await this.nowHistory.find({
      where: { userId },
      order: { endedAt: 'ASC' },
    });
    return rows.map((entry) => ({
      id: entry.id,
      text: entry.text,
      startedAt: entry.startedAt.toISOString(),
      endedAt: entry.endedAt.toISOString(),
      createdAt: entry.createdAt.toISOString(),
    }));
  }
}
