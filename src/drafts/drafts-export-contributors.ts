import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  DataExportContribution,
  ExportContributor,
} from '../account/data-export-contributor';
import { Draft } from './entities/draft.entity';

/**
 * `saved` -> `drafts`: the member's unfinished writing (applications,
 * pitches, posts, replies), each with the content saved so far.
 */
@ExportContributor({ covers: [Draft] })
export class DraftsExportContributor implements DataExportContribution {
  readonly category = 'saved';
  readonly archiveKey = 'drafts';

  constructor(
    @InjectRepository(Draft)
    private readonly drafts: Repository<Draft>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const rows = await this.drafts.find({
      where: { userId },
      order: { createdAt: 'ASC' },
    });
    return rows.map((draft) => ({
      id: draft.id,
      kind: draft.kind,
      payload: draft.payload,
      meta: draft.meta,
      version: draft.version,
      createdAt: draft.createdAt.toISOString(),
      updatedAt: draft.updatedAt.toISOString(),
    }));
  }
}
