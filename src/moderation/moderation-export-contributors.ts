import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  DataExportContribution,
  ExportContributor,
  isoOrNull,
} from '../account/data-export-contributor';
import { Appeal } from './entities/appeal.entity';

/**
 * `reports` -> `appeals`: the appeals the member filed against a moderation
 * decision, in the shape `toMemberAppealDTO` already shows them: their
 * argument, where the appeal stands and the decision they received. The
 * severity and the response deadline are the moderators' queue fields and
 * stay out.
 */
@ExportContributor({ covers: [Appeal] })
export class AppealsExportContributor implements DataExportContribution {
  readonly category = 'reports';
  readonly archiveKey = 'appeals';

  constructor(
    @InjectRepository(Appeal)
    private readonly appeals: Repository<Appeal>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const rows = await this.appeals.find({
      where: { appellantId: userId },
      order: { createdAt: 'ASC' },
    });
    return rows.map((appeal) => ({
      id: appeal.id,
      community: appeal.community,
      argument: appeal.argument,
      status: appeal.status,
      decision: appeal.decision,
      createdAt: appeal.createdAt.toISOString(),
      decidedAt: isoOrNull(appeal.decidedAt),
    }));
  }
}
