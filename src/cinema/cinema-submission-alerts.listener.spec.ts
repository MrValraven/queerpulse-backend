import { Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { NotificationType } from '../notifications/entities/notification.entity';
import { NotificationsService } from '../notifications/notifications.service';
import {
  CINEMA_SUBMISSION_DECIDED_ALERT_SQL,
  CinemaSubmissionAlertsListener,
} from './cinema-submission-alerts.listener';

describe('CinemaSubmissionAlertsListener', () => {
  let query: jest.Mock;
  let notifications: { createForRecipients: jest.Mock };
  let listener: CinemaSubmissionAlertsListener;

  beforeEach(() => {
    query = jest.fn().mockResolvedValue([
      {
        submission_id: 'sub-1',
        user_id: 'submitter-1',
        film_title: 'Night',
        decision: 'accepted',
      },
    ]);
    notifications = { createForRecipients: jest.fn().mockResolvedValue([]) };
    listener = new CinemaSubmissionAlertsListener(
      { query } as unknown as DataSource,
      notifications as unknown as NotificationsService,
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('tells the submitter the decision', async () => {
    await listener.onSubmissionDecided({ submissionId: 'sub-1' });
    expect(query).toHaveBeenCalledWith(CINEMA_SUBMISSION_DECIDED_ALERT_SQL, [
      'sub-1',
    ]);
    expect(notifications.createForRecipients).toHaveBeenCalledWith(
      ['submitter-1'],
      NotificationType.CinemaSubmissionDecided,
      { submissionId: 'sub-1', filmTitle: 'Night', decision: 'accepted' },
    );
  });

  it('reads only accepted or declined submissions of an active submitter and never the private fields', () => {
    expect(CINEMA_SUBMISSION_DECIDED_ALERT_SQL).toContain(
      `"submission"."status" IN ('accepted', 'declined')`,
    );
    expect(CINEMA_SUBMISSION_DECIDED_ALERT_SQL).toContain(
      `"submitter_account"."status" = 'active'`,
    );
    expect(CINEMA_SUBMISSION_DECIDED_ALERT_SQL).not.toContain('screener_url');
    expect(CINEMA_SUBMISSION_DECIDED_ALERT_SQL).not.toContain('notes');
    expect(CINEMA_SUBMISSION_DECIDED_ALERT_SQL).not.toContain('decision_note');
  });

  it('stays silent for a withdrawn submission or an inactive account', async () => {
    query.mockResolvedValue([]);
    await listener.onSubmissionDecided({ submissionId: 'sub-1' });
    expect(notifications.createForRecipients).not.toHaveBeenCalled();
  });

  it('swallows a failure with a warning naming the cause', async () => {
    notifications.createForRecipients.mockRejectedValue(
      new Error('connection reset'),
    );
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    await expect(
      listener.onSubmissionDecided({ submissionId: 'sub-1' }),
    ).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('connection reset'),
    );
  });
});
