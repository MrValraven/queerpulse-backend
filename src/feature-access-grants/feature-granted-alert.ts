import { Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { reportBackgroundError } from '../common/report-background-error';
import { NotificationsService } from '../notifications/notifications.service';
import { FeatureAccess } from './feature-access';

export interface FeatureGrantedAlertDependencies {
  dataSource: Pick<DataSource, 'query'>;
  notifications: Pick<NotificationsService, 'createForRecipients'>;
  logger: Pick<Logger, 'error'>;
}

/**
 * Tells a member their feature access was granted. Best effort and
 * post-commit: the recipient is read again, so a grant revoked or an account
 * paused since sends nothing. The staff member who granted it is never read,
 * and the payload is empty. A failure is swallowed and reported under the
 * feature's background error tag.
 */
export async function notifyGrantedMember(
  featureAccess: FeatureAccess,
  dependencies: FeatureGrantedAlertDependencies,
  userId: string,
): Promise<void> {
  const { notificationType, backgroundErrorTag } = featureAccess.spec.alert;
  try {
    const rows: { user_id: string }[] = await dependencies.dataSource.query(
      featureAccess.sql.grantedAlert,
      [userId],
    );
    if (!rows.length) {
      return;
    }
    await dependencies.notifications.createForRecipients(
      [userId],
      notificationType,
      {},
    );
  } catch (error) {
    reportBackgroundError(dependencies.logger, backgroundErrorTag, error);
  }
}
