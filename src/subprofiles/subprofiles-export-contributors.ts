import { InjectRepository } from '@nestjs/typeorm';
import { ObjectLiteral, Repository } from 'typeorm';
import {
  DataExportContribution,
  ExportContributor,
  isoOrNull,
} from '../account/data-export-contributor';
import { SubprofileAddressHistory } from './entities/subprofile-address-history.entity';
import { SubprofileAffiliation } from './entities/subprofile-affiliation.entity';
import { SubprofileEndorsement } from './entities/subprofile-endorsement.entity';
import { SubprofileFeed } from './entities/subprofile-feed.entity';
import { SubprofileFollower } from './entities/subprofile-follower.entity';
import { SubprofileInvite } from './entities/subprofile-invite.entity';
import { SubprofileItem } from './entities/subprofile-item.entity';
import { SubprofileMember } from './entities/subprofile-member.entity';
import { SubprofileSocialLink } from './entities/subprofile-social-link.entity';
import { Subprofile } from './entities/subprofile.entity';

@ExportContributor({ covers: [Subprofile] })
export class SubprofilesExportContributor implements DataExportContribution {
  readonly category = 'subprofiles';
  readonly archiveKey = 'subprofiles';

  constructor(
    @InjectRepository(Subprofile)
    private readonly subprofiles: Repository<Subprofile>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const rows = await this.subprofiles.find({
      where: { userId },
      order: { createdAt: 'ASC' },
    });
    return rows.map((subprofile) => ({
      id: subprofile.id,
      kind: subprofile.kind,
      slug: subprofile.slug,
      handle: subprofile.handle,
      displayName: subprofile.displayName,
      tagline: subprofile.tagline,
      bio: subprofile.bio,
      status: subprofile.status,
      linkVisibility: subprofile.linkVisibility,
      createdAt: subprofile.createdAt.toISOString(),
    }));
  }
}

/**
 * `subprofiles` -> `personaActivity`: the member's ties to personas beyond
 * the ones they created. Shared personas they co-own, the endorsements they
 * gave, the personas they follow, and the co-owner invites they sent and
 * received (the other person by id).
 */
@ExportContributor({
  covers: [
    SubprofileMember,
    SubprofileEndorsement,
    SubprofileFollower,
    SubprofileInvite,
  ],
})
export class PersonaActivityExportContributor implements DataExportContribution {
  readonly category = 'subprofiles';
  readonly archiveKey = 'personaActivity';

  constructor(
    @InjectRepository(SubprofileMember)
    private readonly subprofileMembers: Repository<SubprofileMember>,
    @InjectRepository(SubprofileEndorsement)
    private readonly endorsements: Repository<SubprofileEndorsement>,
    @InjectRepository(SubprofileFollower)
    private readonly followers: Repository<SubprofileFollower>,
    @InjectRepository(SubprofileInvite)
    private readonly subprofileInvites: Repository<SubprofileInvite>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const [coOwned, endorsements, follows, invites] = await Promise.all([
      this.subprofileMembers.find({
        where: { userId },
        order: { joinedAt: 'ASC' },
      }),
      this.endorsements.find({
        where: { endorserId: userId },
        order: { createdAt: 'ASC' },
      }),
      this.followers.find({
        where: { followerId: userId },
        order: { createdAt: 'ASC' },
      }),
      this.subprofileInvites.find({
        where: [{ invitedByUserId: userId }, { invitedUserId: userId }],
        order: { createdAt: 'ASC' },
      }),
    ]);
    return [
      ...coOwned.map((membership) => ({
        type: 'coOwner' as const,
        id: membership.id,
        subprofileId: membership.subprofileId,
        position: membership.position,
        joinedAt: membership.joinedAt.toISOString(),
      })),
      ...endorsements.map((endorsement) => ({
        type: 'endorsement' as const,
        id: endorsement.id,
        subprofileId: endorsement.subprofileId,
        note: endorsement.note,
        withdrawnAt: isoOrNull(endorsement.withdrawnAt),
        createdAt: endorsement.createdAt.toISOString(),
      })),
      ...follows.map((follow) => ({
        type: 'follow' as const,
        id: follow.id,
        subprofileId: follow.subprofileId,
        createdAt: follow.createdAt.toISOString(),
      })),
      ...invites.map((invite) => {
        const isSent = invite.invitedByUserId === userId;
        return {
          type: 'invite' as const,
          direction: isSent ? ('sent' as const) : ('received' as const),
          subprofileId: invite.subprofileId,
          counterpartyId: isSent
            ? invite.invitedUserId
            : invite.invitedByUserId,
          status: invite.status,
          createdAt: invite.createdAt.toISOString(),
          respondedAt: isoOrNull(invite.respondedAt),
        };
      }),
    ];
  }
}

/**
 * `subprofiles` -> `personaAddressHistory`: the persona addresses the member
 * released when they handed a persona's creator role to a co-owner. Each row
 * is the old link's slug under the member's own profile and the persona it
 * now forwards to, oldest first.
 */
@ExportContributor({ covers: [SubprofileAddressHistory] })
export class PersonaAddressHistoryExportContributor implements DataExportContribution {
  readonly category = 'subprofiles';
  readonly archiveKey = 'personaAddressHistory';

  constructor(
    @InjectRepository(SubprofileAddressHistory)
    private readonly addressHistory: Repository<SubprofileAddressHistory>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const addresses = await this.addressHistory.find({
      where: { previousUserId: userId },
      order: { movedAt: 'ASC' },
    });
    return addresses.map((address) => ({
      id: address.id,
      subprofileId: address.subprofileId,
      slug: address.slug,
      movedAt: address.movedAt.toISOString(),
    }));
  }
}

/**
 * `subprofiles` -> `personaContent`: what is on the personas the member
 * created or co-owns. The items in each section, the social links, the
 * events and communities the persona lists, and the podcast feeds connected
 * to it (the feed URL and settings; the episodes staged from a feed belong to
 * the podcast's public listing, and the ones they chose to publish are
 * already here as items). Read through a join on the persona's
 * creator and its co-owner seats, so only personas the member holds
 * contribute.
 */
@ExportContributor({
  covers: [
    SubprofileItem,
    SubprofileSocialLink,
    SubprofileAffiliation,
    SubprofileFeed,
  ],
})
export class PersonaContentExportContributor implements DataExportContribution {
  readonly category = 'subprofiles';
  readonly archiveKey = 'personaContent';

  constructor(
    @InjectRepository(SubprofileItem)
    private readonly subprofileItems: Repository<SubprofileItem>,
    @InjectRepository(SubprofileSocialLink)
    private readonly subprofileSocialLinks: Repository<SubprofileSocialLink>,
    @InjectRepository(SubprofileAffiliation)
    private readonly subprofileAffiliations: Repository<SubprofileAffiliation>,
    @InjectRepository(SubprofileFeed)
    private readonly subprofileFeeds: Repository<SubprofileFeed>,
  ) {}

  /** Rows of a persona-keyed table for the personas this member holds. */
  private heldPersonaRows<Entity extends ObjectLiteral>(
    repository: Repository<Entity>,
    alias: string,
    userId: string,
  ): Promise<Entity[]> {
    return repository
      .createQueryBuilder(alias)
      .innerJoin(
        Subprofile,
        'subprofile',
        `${alias}.subprofileId = subprofile.id`,
      )
      .leftJoin(
        SubprofileMember,
        'coOwner',
        'coOwner.subprofileId = subprofile.id AND coOwner.userId = :userId',
        { userId },
      )
      .where('(subprofile.userId = :userId OR coOwner.id IS NOT NULL)', {
        userId,
      })
      .orderBy(`${alias}.createdAt`, 'ASC')
      .getMany();
  }

  async buildContribution(userId: string): Promise<unknown> {
    const [items, socialLinks, affiliations, feeds] = await Promise.all([
      this.heldPersonaRows(this.subprofileItems, 'item', userId),
      this.heldPersonaRows(this.subprofileSocialLinks, 'socialLink', userId),
      this.heldPersonaRows(this.subprofileAffiliations, 'affiliation', userId),
      this.heldPersonaRows(this.subprofileFeeds, 'feed', userId),
    ]);
    return [
      ...items.map((item) => ({
        type: 'item' as const,
        id: item.id,
        subprofileId: item.subprofileId,
        section: item.section,
        title: item.title,
        subtitle: item.subtitle,
        description: item.description,
        url: item.url,
        imageUrl: item.imageUrl,
        date: item.date,
        meta: item.meta,
        tags: item.tags,
        collaborators: item.collaborators,
        isFeatured: item.isFeatured,
        position: item.position,
        venue: item.venue,
        doors: item.doors,
        ticketUrl: item.ticketUrl,
        gigState: item.gigState,
        medium: item.medium,
        dimensions: item.dimensions,
        edition: item.edition,
        workState: item.workState,
        structured: item.structured,
        createdAt: item.createdAt.toISOString(),
      })),
      ...socialLinks.map((link) => ({
        type: 'socialLink' as const,
        id: link.id,
        subprofileId: link.subprofileId,
        platform: link.platform,
        urlOrHandle: link.urlOrHandle,
        position: link.position,
        createdAt: link.createdAt.toISOString(),
      })),
      ...affiliations.map((affiliation) => ({
        type: 'affiliation' as const,
        id: affiliation.id,
        subprofileId: affiliation.subprofileId,
        targetType: affiliation.targetType,
        targetSlug: affiliation.targetSlug,
        role: affiliation.role,
        position: affiliation.position,
        createdAt: affiliation.createdAt.toISOString(),
      })),
      ...feeds.map((feed) => ({
        type: 'podcastFeed' as const,
        id: feed.id,
        subprofileId: feed.subprofileId,
        feedUrl: feed.feedUrl,
        section: feed.section,
        title: feed.title,
        author: feed.author,
        imageUrl: feed.imageKey,
        autoPublish: feed.autoPublish,
        connectedByYou: feed.createdById === userId,
        lastSyncedAt: feed.lastSyncedAt
          ? feed.lastSyncedAt.toISOString()
          : null,
        createdAt: feed.createdAt.toISOString(),
      })),
    ];
  }
}
