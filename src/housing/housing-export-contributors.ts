import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  DataExportContribution,
  ExportContributor,
} from '../account/data-export-contributor';
import { CoopJoinRequest } from './entities/coop-join-request.entity';

/**
 * `housing` -> `coopJoinRequests`: the requests the member made to join a
 * housing co-op, with the name and household size they gave, their note and
 * where the request stands.
 */
@ExportContributor({ covers: [CoopJoinRequest] })
export class CoopJoinRequestsExportContributor implements DataExportContribution {
  readonly category = 'housing';
  readonly archiveKey = 'coopJoinRequests';

  constructor(
    @InjectRepository(CoopJoinRequest)
    private readonly coopJoinRequests: Repository<CoopJoinRequest>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const rows = await this.coopJoinRequests.find({
      where: { userId },
      order: { createdAt: 'ASC' },
    });
    return rows.map((request) => ({
      id: request.id,
      coopId: request.coopId,
      name: request.name,
      householdSize: request.householdSize,
      note: request.note,
      status: request.status,
      createdAt: request.createdAt.toISOString(),
    }));
  }
}
