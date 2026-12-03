import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  DataExportContribution,
  ExportContributor,
} from '../account/data-export-contributor';
import { HousingSavedSearch } from './entities/housing-saved-search.entity';

/**
 * `housing` -> `savedSearches`: the housing searches the member saved, with
 * their criteria and whether alerts are on.
 */
@ExportContributor({ covers: [HousingSavedSearch] })
export class HousingSavedSearchesExportContributor implements DataExportContribution {
  readonly category = 'housing';
  readonly archiveKey = 'savedSearches';

  constructor(
    @InjectRepository(HousingSavedSearch)
    private readonly housingSavedSearches: Repository<HousingSavedSearch>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const rows = await this.housingSavedSearches.find({
      where: { memberId: userId },
      order: { createdAt: 'ASC' },
    });
    return rows.map((search) => ({
      id: search.id,
      name: search.name,
      criteria: search.criteria,
      alertsEnabled: search.alertsEnabled,
      createdAt: search.createdAt.toISOString(),
      updatedAt: search.updatedAt.toISOString(),
    }));
  }
}
