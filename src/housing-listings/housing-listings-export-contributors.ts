import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  DataExportContribution,
  ExportContributor,
} from '../account/data-export-contributor';
import { HousingListing } from './entities/housing-listing.entity';

/**
 * `housing` -> `housing`: the housing listings the member owns. The same
 * category also writes `flatmateProfile`, `viewings`, `groupJoinRequests` and
 * `coopJoinRequests` (ENG-495, each written by the export contributors file of
 * its own domain), so one Housing checkbox takes everything the member holds
 * in the housing domain.
 */
@ExportContributor({ covers: [HousingListing] })
export class HousingExportContributor implements DataExportContribution {
  readonly category = 'housing';
  readonly archiveKey = 'housing';

  constructor(
    @InjectRepository(HousingListing)
    private readonly housingListings: Repository<HousingListing>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    // `withDeleted` (ENG-466): a listing the member deleted is a soft-deleted
    // row that is still theirs, so it belongs in their export. Deleting it
    // cleared its address and coordinates, and none of those are exported.
    const rows = await this.housingListings.find({
      where: { ownerId: userId },
      order: { createdAt: 'ASC' },
      withDeleted: true,
    });
    return rows.map((housingListing) => ({
      id: housingListing.id,
      slug: housingListing.slug,
      title: housingListing.title,
      city: housingListing.city,
      rentEuros: housingListing.rentEuros,
      status: housingListing.status,
      createdAt: housingListing.createdAt.toISOString(),
      deletedAt: housingListing.deletedAt
        ? housingListing.deletedAt.toISOString()
        : null,
    }));
  }
}
