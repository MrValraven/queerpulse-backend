import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  DataExportContribution,
  ExportContributor,
  isoOrNull,
} from '../account/data-export-contributor';
import { deviceLabelFromUserAgent } from '../auth/device-label';
import { PushSubscription } from './entities/push-subscription.entity';

/**
 * `notifications` -> `pushDevices`: the browsers and phones the member turned
 * push notifications on for. The endpoint URL and the two keys are what a
 * sender needs to push to the device, so they are never read; the device
 * travels as its user agent and the readable label the security page uses.
 */
@ExportContributor({ covers: [PushSubscription] })
export class PushDevicesExportContributor implements DataExportContribution {
  readonly category = 'notifications';
  readonly archiveKey = 'pushDevices';

  constructor(
    @InjectRepository(PushSubscription)
    private readonly pushSubscriptions: Repository<PushSubscription>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const rows = await this.pushSubscriptions.find({
      select: { id: true, userAgent: true, createdAt: true, lastUsedAt: true },
      where: { userId },
      order: { createdAt: 'ASC' },
    });
    return rows.map((subscription) => ({
      id: subscription.id,
      deviceLabel: subscription.userAgent
        ? deviceLabelFromUserAgent(subscription.userAgent)
        : null,
      userAgent: subscription.userAgent,
      createdAt: subscription.createdAt.toISOString(),
      lastUsedAt: isoOrNull(subscription.lastUsedAt),
    }));
  }
}
