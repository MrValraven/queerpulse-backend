import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  DataExportContribution,
  ExportContributor,
  isoOrNull,
} from '../account/data-export-contributor';
import { BarterListing } from './entities/barter-listing.entity';
import { BarterProposal } from './entities/barter-proposal.entity';

/**
 * `listings` -> `barter`: the barter listings the member posted and the
 * proposals they made on other members' listings.
 */
@ExportContributor({ covers: [BarterListing, BarterProposal] })
export class BarterExportContributor implements DataExportContribution {
  readonly category = 'listings';
  readonly archiveKey = 'barter';

  constructor(
    @InjectRepository(BarterListing)
    private readonly barterListings: Repository<BarterListing>,
    @InjectRepository(BarterProposal)
    private readonly barterProposals: Repository<BarterProposal>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const [listings, proposals] = await Promise.all([
      this.barterListings.find({
        where: { ownerId: userId },
        order: { createdAt: 'ASC' },
      }),
      this.barterProposals.find({
        where: { proposerId: userId },
        order: { createdAt: 'ASC' },
      }),
    ]);
    return [
      ...listings.map((listing) => ({
        type: 'listing' as const,
        id: listing.id,
        barterCategory: listing.category,
        mode: listing.mode,
        offer: listing.offer,
        want: listing.want,
        offerDetail: listing.offerDetail,
        wantDetail: listing.wantDetail,
        tags: listing.tags,
        status: listing.status,
        createdAt: listing.createdAt.toISOString(),
        updatedAt: listing.updatedAt.toISOString(),
      })),
      ...proposals.map((proposal) => ({
        type: 'proposal' as const,
        id: proposal.id,
        listingId: proposal.listingId,
        message: proposal.message,
        status: proposal.status,
        decidedAt: isoOrNull(proposal.decidedAt),
        createdAt: proposal.createdAt.toISOString(),
      })),
    ];
  }
}
