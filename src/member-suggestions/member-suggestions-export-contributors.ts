import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  DataExportContribution,
  ExportContributor,
} from '../account/data-export-contributor';
import { MemberSuggestionDismissal } from './entities/member-suggestion-dismissal.entity';

/**
 * `connections` -> `suggestionDismissals`: the members the member asked to
 * stop being suggested to them.
 */
@ExportContributor({ covers: [MemberSuggestionDismissal] })
export class SuggestionDismissalsExportContributor implements DataExportContribution {
  readonly category = 'connections';
  readonly archiveKey = 'suggestionDismissals';

  constructor(
    @InjectRepository(MemberSuggestionDismissal)
    private readonly dismissals: Repository<MemberSuggestionDismissal>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const rows = await this.dismissals.find({
      where: { userId },
      order: { createdAt: 'ASC' },
    });
    return rows.map((dismissal) => ({
      id: dismissal.id,
      dismissedUserId: dismissal.dismissedUserId,
      createdAt: dismissal.createdAt.toISOString(),
    }));
  }
}
