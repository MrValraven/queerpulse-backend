import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  DataExportContribution,
  ExportContributor,
  isoOrNull,
} from '../account/data-export-contributor';
import { GroupJoinRequest } from './entities/group-join-request.entity';
import { GroupListing } from './entities/group-listing.entity';

/**
 * `housing` -> `groupJoinRequests`: the requests the member made to join an
 * access-gated housing group, with the name they gave, their own words on
 * their relationship to the community, their screening answers (each with the
 * question as it was asked) and where the request stands.
 */
@ExportContributor({ covers: [GroupJoinRequest] })
export class GroupJoinRequestsExportContributor implements DataExportContribution {
  readonly category = 'housing';
  readonly archiveKey = 'groupJoinRequests';

  constructor(
    @InjectRepository(GroupJoinRequest)
    private readonly groupJoinRequests: Repository<GroupJoinRequest>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const rows = await this.groupJoinRequests.find({
      where: { userId },
      order: { createdAt: 'ASC' },
    });
    return rows.map((request) => ({
      id: request.id,
      groupId: request.groupId,
      name: request.name,
      relationship: request.relationship,
      answers: request.answers,
      note: request.note,
      status: request.status,
      createdAt: request.createdAt.toISOString(),
    }));
  }
}

/**
 * `housing` -> `groupListings`: the listings the member posted to a housing
 * group, with where each stands. The risk score, its reasons, the hide flag
 * and the reviewer's decision are the moderators' working record and stay
 * out.
 */
@ExportContributor({ covers: [GroupListing] })
export class GroupListingsExportContributor implements DataExportContribution {
  readonly category = 'housing';
  readonly archiveKey = 'groupListings';

  constructor(
    @InjectRepository(GroupListing)
    private readonly groupListings: Repository<GroupListing>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const rows = await this.groupListings.find({
      where: { postedByUserId: userId },
      order: { createdAt: 'ASC' },
    });
    return rows.map((listing) => ({
      id: listing.id,
      groupId: listing.groupId,
      title: listing.title,
      description: listing.description,
      neighbourhood: listing.neighbourhood,
      priceEuros: listing.priceEuros,
      accessibilityInfo: listing.accessibilityInfo,
      status: listing.status,
      decidedAt: isoOrNull(listing.decidedAt),
      createdAt: listing.createdAt.toISOString(),
      updatedAt: listing.updatedAt.toISOString(),
    }));
  }
}
