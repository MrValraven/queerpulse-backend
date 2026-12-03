import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  DataExportContribution,
  ExportContributor,
} from '../account/data-export-contributor';
import { ConnectionNote } from './entities/connection-note.entity';

/**
 * `connections` -> `connectionNotes`: the private notes the member keeps on
 * their connections.
 */
@ExportContributor({ covers: [ConnectionNote] })
export class ConnectionNotesExportContributor implements DataExportContribution {
  readonly category = 'connections';
  readonly archiveKey = 'connectionNotes';

  constructor(
    @InjectRepository(ConnectionNote)
    private readonly connectionNotes: Repository<ConnectionNote>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const rows = await this.connectionNotes.find({
      where: { authorId: userId },
      order: { createdAt: 'ASC' },
    });
    return rows.map((note) => ({
      id: note.id,
      connectionId: note.connectionId,
      body: note.body,
      createdAt: note.createdAt.toISOString(),
      updatedAt: note.updatedAt.toISOString(),
    }));
  }
}
