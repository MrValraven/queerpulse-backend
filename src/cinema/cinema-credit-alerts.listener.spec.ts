import { Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { NotificationType } from '../notifications/entities/notification.entity';
import { NotificationsService } from '../notifications/notifications.service';
import {
  CINEMA_CREDIT_ALERT_SQL,
  CINEMA_CREDIT_RECIPIENTS_SQL,
  CinemaCreditAlertsListener,
} from './cinema-credit-alerts.listener';

const ALERT_ROW = {
  credit_id: 'credit-1',
  role: 'director',
  title_slug: 'night',
  film_title: 'Night',
  persona_id: 'persona-1',
  persona_name: 'Ana Films',
};

describe('CinemaCreditAlertsListener', () => {
  let query: jest.Mock;
  let notifications: { createForRecipients: jest.Mock };
  let listener: CinemaCreditAlertsListener;

  beforeEach(() => {
    query = jest.fn((sql: string) =>
      Promise.resolve(
        sql === CINEMA_CREDIT_RECIPIENTS_SQL
          ? [{ user_id: 'owner-1' }, { user_id: 'owner-2' }]
          : [ALERT_ROW],
      ),
    );
    notifications = { createForRecipients: jest.fn().mockResolvedValue([]) };
    listener = new CinemaCreditAlertsListener(
      { query } as unknown as DataSource,
      notifications as unknown as NotificationsService,
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('notifies every owner of the persona with the contract payload and no actor', async () => {
    await listener.onCreditsVisible({ creditIds: ['credit-1'] });
    expect(query).toHaveBeenCalledWith(CINEMA_CREDIT_ALERT_SQL, ['credit-1']);
    expect(query).toHaveBeenCalledWith(CINEMA_CREDIT_RECIPIENTS_SQL, [
      'persona-1',
    ]);
    expect(notifications.createForRecipients).toHaveBeenCalledWith(
      ['owner-1', 'owner-2'],
      NotificationType.CinemaCredited,
      {
        creditId: 'credit-1',
        titleSlug: 'night',
        filmTitle: 'Night',
        role: 'director',
        subprofileId: 'persona-1',
        personaName: 'Ana Films',
      },
    );
    expect(notifications.createForRecipients.mock.calls[0]).toHaveLength(3);
  });

  it('reads the credit only while the title is visible and the persona listenable', () => {
    expect(CINEMA_CREDIT_ALERT_SQL).toContain(`"title"."status" = 'ready'`);
    expect(CINEMA_CREDIT_ALERT_SQL).toContain('"title"."removed_at" IS NULL');
    expect(CINEMA_CREDIT_ALERT_SQL).toContain('"persona"."handle" IS NOT NULL');
    expect(CINEMA_CREDIT_ALERT_SQL).toContain(
      `COALESCE(NULLIF(btrim("persona"."display_name"), ''), "persona"."handle")`,
    );
  });

  it('asks for active members of the persona without a Cinema grant check', () => {
    expect(CINEMA_CREDIT_RECIPIENTS_SQL).toContain('"subprofile_members"');
    expect(CINEMA_CREDIT_RECIPIENTS_SQL).toContain(
      `"member_account"."status" = 'active'`,
    );
    expect(CINEMA_CREDIT_RECIPIENTS_SQL).toContain(
      'ORDER BY "persona_member"."user_id" ASC',
    );
    expect(CINEMA_CREDIT_RECIPIENTS_SQL).not.toContain('cinema_access_grants');
  });

  it('sends nothing for a credit whose title was taken down before the listener ran', async () => {
    query.mockResolvedValue([]);
    await listener.onCreditsVisible({ creditIds: ['credit-1'] });
    expect(notifications.createForRecipients).not.toHaveBeenCalled();
  });

  it('sends nothing when the persona has no active owner left', async () => {
    query.mockImplementation((sql: string) =>
      Promise.resolve(sql === CINEMA_CREDIT_RECIPIENTS_SQL ? [] : [ALERT_ROW]),
    );
    await listener.onCreditsVisible({ creditIds: ['credit-1'] });
    expect(notifications.createForRecipients).not.toHaveBeenCalled();
  });

  it('logs one failed credit and still sends the rest', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    notifications.createForRecipients
      .mockRejectedValueOnce(new Error('connection reset'))
      .mockResolvedValue([]);
    await expect(
      listener.onCreditsVisible({ creditIds: ['credit-1', 'credit-2'] }),
    ).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('Cinema credit alert failed for credit credit-1'),
    );
    expect(notifications.createForRecipients).toHaveBeenCalledTimes(2);
  });
});
