import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { DataSource } from 'typeorm';
import { notifyGrantedMember } from '../feature-access-grants/feature-granted-alert';
import { NotificationsService } from '../notifications/notifications.service';
import { CINEMA_ACCESS } from './cinema-access.feature';
import {
  CINEMA_ACCESS_GRANTED,
  CinemaAccessGrantedEvent,
} from './cinema.events';

/** `$1` the member. One row while the grant stands and the account is active. */
export const CINEMA_ACCESS_GRANTED_ALERT_SQL = CINEMA_ACCESS.sql.grantedAlert;

/**
 * Tells a member their Cinema access was granted, through
 * `notifyGrantedMember`. Best effort and post-commit, with an empty payload.
 */
@Injectable()
export class CinemaAccessAlertsListener {
  private readonly logger = new Logger(CinemaAccessAlertsListener.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly notifications: NotificationsService,
  ) {}

  @OnEvent(CINEMA_ACCESS_GRANTED)
  async onAccessGranted(event: CinemaAccessGrantedEvent): Promise<void> {
    await notifyGrantedMember(
      CINEMA_ACCESS,
      {
        dataSource: this.dataSource,
        notifications: this.notifications,
        logger: this.logger,
      },
      event.userId,
    );
  }
}
