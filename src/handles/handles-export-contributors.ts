import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  DataExportContribution,
  ExportContributor,
} from '../account/data-export-contributor';
import { HandleHistory } from './entities/handle-history.entity';
import { Handle } from './entities/handle.entity';

/**
 * `profile` -> `handles`: the member's current @handle and the handles they
 * released, with when each one can be claimed again.
 */
@ExportContributor({ covers: [Handle, HandleHistory] })
export class HandlesExportContributor implements DataExportContribution {
  readonly category = 'profile';
  readonly archiveKey = 'handles';

  constructor(
    @InjectRepository(Handle)
    private readonly handles: Repository<Handle>,
    @InjectRepository(HandleHistory)
    private readonly handleHistory: Repository<HandleHistory>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const [current, released] = await Promise.all([
      this.handles.find({ where: { userId }, order: { createdAt: 'ASC' } }),
      this.handleHistory.find({
        where: { previousOwnerUserId: userId },
        order: { releasedAt: 'ASC' },
      }),
    ]);
    return [
      ...current.map((handle) => ({
        type: 'current' as const,
        name: handle.name,
        createdAt: handle.createdAt.toISOString(),
      })),
      ...released.map((handle) => ({
        type: 'released' as const,
        name: handle.name,
        releasedAt: handle.releasedAt.toISOString(),
        reclaimableAt: handle.reclaimableAt.toISOString(),
        isForwarding: handle.isForwarding,
      })),
    ];
  }
}
