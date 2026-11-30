import { DataSource } from 'typeorm';
import { NotificationType } from '../notifications/entities/notification.entity';
import { NotificationsService } from '../notifications/notifications.service';
import {
  CINEMA_ACCESS_GRANTED_ALERT_SQL,
  CinemaAccessAlertsListener,
} from './cinema-access-alerts.listener';

const MEMBER = 'fa000000-0000-4000-8000-000000000001';

describe('CinemaAccessAlertsListener', () => {
  let query: jest.Mock;
  let notifications: { createForRecipients: jest.Mock };
  let listener: CinemaAccessAlertsListener;

  beforeEach(() => {
    query = jest.fn().mockResolvedValue([{ user_id: MEMBER }]);
    notifications = { createForRecipients: jest.fn().mockResolvedValue([]) };
    listener = new CinemaAccessAlertsListener(
      { query } as unknown as DataSource,
      notifications as unknown as NotificationsService,
    );
  });

  it('sends CinemaAccessGranted with an empty payload while the grant stands and the member is active', async () => {
    await listener.onAccessGranted({ userId: MEMBER });
    expect(query).toHaveBeenCalledWith(CINEMA_ACCESS_GRANTED_ALERT_SQL, [
      MEMBER,
    ]);
    expect(notifications.createForRecipients.mock.calls).toEqual([
      [[MEMBER], NotificationType.CinemaAccessGranted, {}],
    ]);
    expect(CINEMA_ACCESS_GRANTED_ALERT_SQL).toContain('"cinema_access_grants"');
    expect(CINEMA_ACCESS_GRANTED_ALERT_SQL).toContain(
      `"member_account"."status" = 'active'`,
    );
  });

  it('sends nothing when the grant is gone', async () => {
    query.mockResolvedValue([]);
    await listener.onAccessGranted({ userId: MEMBER });
    expect(notifications.createForRecipients).not.toHaveBeenCalled();
  });

  it('swallows a failure with a warning naming the cause', async () => {
    notifications.createForRecipients.mockRejectedValue(
      new Error('connection reset'),
    );
    const warn = jest
      .spyOn(
        (listener as unknown as { logger: { warn: () => void } }).logger,
        'warn',
      )
      .mockImplementation();
    await expect(
      listener.onAccessGranted({ userId: MEMBER }),
    ).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('connection reset'),
    );
  });
});
