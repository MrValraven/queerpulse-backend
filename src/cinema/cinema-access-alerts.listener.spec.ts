import { DataSource } from 'typeorm';
import { reportBackgroundError } from '../common/report-background-error';
import { NotificationsService } from '../notifications/notifications.service';
import { CinemaAccessAlertsListener } from './cinema-access-alerts.listener';

jest.mock('../common/report-background-error');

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

  it('sends nothing when the grant is gone', async () => {
    query.mockResolvedValue([]);
    await listener.onAccessGranted({ userId: MEMBER });
    expect(notifications.createForRecipients).not.toHaveBeenCalled();
  });

  it('swallows a failure and reports it as a background error', async () => {
    const failure = new Error('connection reset');
    notifications.createForRecipients.mockRejectedValue(failure);
    await expect(
      listener.onAccessGranted({ userId: MEMBER }),
    ).resolves.toBeUndefined();
    expect(reportBackgroundError).toHaveBeenCalledWith(
      expect.anything(),
      'cinema-access-granted-alert',
      failure,
    );
  });
});
