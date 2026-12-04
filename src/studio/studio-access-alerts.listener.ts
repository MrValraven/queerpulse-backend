import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { DataSource } from 'typeorm';
import { notifyGrantedMember } from '../feature-access-grants/feature-granted-alert';
import { NotificationsService } from '../notifications/notifications.service';
import { STUDIO_ACCESS } from './studio-access.feature';
import {
  STUDIO_ACCESS_GRANTED,
  StudioAccessGrantedEvent,
} from './studio.events';

/** `$1` the member. One row while the grant stands and the account is active. */
export const ACCESS_GRANTED_ALERT_SQL = STUDIO_ACCESS.sql.grantedAlert;

/**
 * Studio landing page: tells a member their Studio access was granted,
 * through `notifyGrantedMember`. Best effort and post-commit, with an empty
 * payload.
 */
@Injectable()
export class StudioAccessAlertsListener {
  private readonly logger = new Logger(StudioAccessAlertsListener.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly notifications: NotificationsService,
  ) {}

  @OnEvent(STUDIO_ACCESS_GRANTED)
  async onAccessGranted(event: StudioAccessGrantedEvent): Promise<void> {
    await notifyGrantedMember(
      STUDIO_ACCESS,
      {
        dataSource: this.dataSource,
        notifications: this.notifications,
        logger: this.logger,
      },
      event.userId,
    );
  }
}
