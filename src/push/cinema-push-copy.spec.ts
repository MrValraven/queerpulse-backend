import {
  Notification,
  NotificationType,
} from '../notifications/entities/notification.entity';
import { NotificationBatchCreatedEvent } from '../notifications/notification.events';
import { NotificationPushThrottleService } from '../notifications/notification-push-throttle.service';
import { CINEMA_CREDIT_ROLES } from '../cinema/cinema.constants';
import { PushNotificationListener } from './push-notification.listener';
import { RICH_PUSH_COPY_PT } from './rich-push-copy';

function makeNotification(
  type: NotificationType,
  payload: Record<string, unknown> = {},
): Notification {
  return {
    id: 'notif-1',
    userId: 'recipient-1',
    type,
    payload,
    read: false,
    bundleKey: null,
    otherActorCount: 0,
    createdAt: new Date('2026-11-30T12:00:00.000Z'),
  };
}

function emit(
  notification: Notification,
  userIds: string[] = ['member-1'],
): NotificationBatchCreatedEvent {
  return {
    userIds,
    type: notification.type,
    payload: notification.payload,
    actorId: null,
    notification,
  };
}

function build(pushDisabledCategories: string[] = []) {
  const push = {
    sendToUsers: jest.fn().mockResolvedValue(undefined),
    sendSplitByPreviewPreference: jest.fn(),
    sendGenericByLanguage: jest.fn(),
  };
  push.sendSplitByPreviewPreference.mockImplementation(
    async (userIds: string[], payload: unknown): Promise<void> => {
      await push.sendToUsers(userIds, payload);
    },
  );
  const notificationPreferences = {
    recipientsPushEnabled: jest
      .fn()
      .mockImplementation((userIds: string[], category: string) =>
        Promise.resolve(
          pushDisabledCategories.includes(category) ? [] : userIds,
        ),
      ),
  };
  const notificationDelivery = {
    recipientsOutsideQuietHours: jest
      .fn()
      .mockImplementation((userIds: string[]) => Promise.resolve(userIds)),
  };
  const throttle = new NotificationPushThrottleService();
  jest
    .spyOn(throttle, 'allowedRecipients')
    .mockImplementation((userIds: string[]) => userIds);
  const listener = new PushNotificationListener(
    { findOne: jest.fn().mockResolvedValue(null) } as never,
    push as never,
    notificationPreferences as never,
    notificationDelivery as never,
    {
      eligibleMessagePushRecipientUserIds: jest
        .fn()
        .mockResolvedValue(new Set()),
    } as never,
    { findOne: jest.fn().mockResolvedValue(null) } as never,
    { query: jest.fn() } as never,
    throttle,
    { kindForSlug: jest.fn().mockResolvedValue(null) } as never,
  );
  return { listener, push, notificationPreferences };
}

const CREDITED_PAYLOAD = {
  creditId: 'credit-1',
  titleSlug: 'night-1a2b3c4d',
  filmTitle: 'Night',
  role: 'co_director',
  subprofileId: 'persona-1',
  personaName: 'Ana Films',
};

describe('Cinema push copy', () => {
  it('pushes the grant with no category gate and opens /cinema', async () => {
    const { listener, push, notificationPreferences } = build(['personas']);
    await listener.handleNotificationBatchCreated(
      emit(makeNotification(NotificationType.CinemaAccessGranted, {})),
    );

    expect(
      notificationPreferences.recipientsPushEnabled,
    ).not.toHaveBeenCalled();
    expect(push.sendSplitByPreviewPreference).toHaveBeenCalledWith(
      ['member-1'],
      expect.objectContaining({
        title: 'You have Cinema access',
        body: 'Cinema is open for you. Tap to start watching.',
        data: { url: '/cinema' },
        l10n: expect.objectContaining({
          titleKey: 'push:cinemaAccessGranted.title',
          bodyKey: 'push:cinemaAccessGranted.body',
        }),
      }),
    );
  });

  it('pushes an accepted decision', async () => {
    const { listener, push, notificationPreferences } = build(['personas']);
    await listener.handleNotificationBatchCreated(
      emit(
        makeNotification(NotificationType.CinemaSubmissionDecided, {
          submissionId: 'submission-1',
          filmTitle: 'Night',
          decision: 'accepted',
        }),
      ),
    );

    expect(
      notificationPreferences.recipientsPushEnabled,
    ).not.toHaveBeenCalled();
    expect(push.sendSplitByPreviewPreference).toHaveBeenCalledWith(
      ['member-1'],
      expect.objectContaining({
        title: 'Your submission was accepted',
        body: 'Night: tap to read the note from our team',
        data: { url: '/cinema/submit/mine' },
        l10n: {
          titleKey: 'push:cinemaSubmissionDecided.accepted.title',
          bodyKey: 'push:cinemaSubmissionDecided.body',
          params: { film: 'Night' },
        },
      }),
    );
  });

  it('pushes a declined decision', async () => {
    const { listener, push } = build();
    await listener.handleNotificationBatchCreated(
      emit(
        makeNotification(NotificationType.CinemaSubmissionDecided, {
          submissionId: 'submission-1',
          filmTitle: 'Night',
          decision: 'declined',
        }),
      ),
    );

    expect(push.sendSplitByPreviewPreference).toHaveBeenCalledWith(
      ['member-1'],
      expect.objectContaining({
        title: 'A decision on your submission',
        body: 'Night: tap to read the note from our team',
        data: { url: '/cinema/submit/mine' },
        l10n: {
          titleKey: 'push:cinemaSubmissionDecided.declined.title',
          bodyKey: 'push:cinemaSubmissionDecided.body',
          params: { film: 'Night' },
        },
      }),
    );
  });

  it('sends no decision push without a film title or with an unknown decision', async () => {
    const { listener, push } = build();
    await listener.handleNotificationBatchCreated(
      emit(
        makeNotification(NotificationType.CinemaSubmissionDecided, {
          submissionId: 'submission-1',
          decision: 'accepted',
        }),
      ),
    );
    await listener.handleNotificationBatchCreated(
      emit(
        makeNotification(NotificationType.CinemaSubmissionDecided, {
          submissionId: 'submission-1',
          filmTitle: 'Night',
          decision: 'withdrawn',
        }),
      ),
    );

    expect(push.sendToUsers).not.toHaveBeenCalled();
  });

  it('pushes a credit behind the Personas switch with the role phrase', async () => {
    const { listener, push, notificationPreferences } = build();
    await listener.handleNotificationBatchCreated(
      emit(makeNotification(NotificationType.CinemaCredited, CREDITED_PAYLOAD)),
    );

    expect(notificationPreferences.recipientsPushEnabled).toHaveBeenCalledWith(
      ['member-1'],
      'personas',
    );
    expect(push.sendSplitByPreviewPreference).toHaveBeenCalledWith(
      ['member-1'],
      expect.objectContaining({
        title: 'You have a new film credit',
        body: 'Ana Films is credited as co-director on Night',
        data: { url: '/cinema/credits' },
        l10n: {
          titleKey: 'push:cinemaCredited.title',
          bodyKey: 'push:cinemaCredited.body.co_director',
          params: { persona: 'Ana Films', film: 'Night' },
        },
      }),
    );
  });

  it('sends no credit push with the Personas switch off, an unknown role or no persona name', async () => {
    const switchedOff = build(['personas']);
    await switchedOff.listener.handleNotificationBatchCreated(
      emit(makeNotification(NotificationType.CinemaCredited, CREDITED_PAYLOAD)),
    );
    expect(switchedOff.push.sendToUsers).not.toHaveBeenCalled();

    const { listener, push } = build();
    await listener.handleNotificationBatchCreated(
      emit(
        makeNotification(NotificationType.CinemaCredited, {
          ...CREDITED_PAYLOAD,
          role: 'gaffer',
        }),
      ),
    );
    await listener.handleNotificationBatchCreated(
      emit(
        makeNotification(NotificationType.CinemaCredited, {
          ...CREDITED_PAYLOAD,
          personaName: '',
        }),
      ),
    );
    expect(push.sendToUsers).not.toHaveBeenCalled();
  });

  it('words the cast and other roles without a role noun', async () => {
    const { listener, push } = build();
    await listener.handleNotificationBatchCreated(
      emit(
        makeNotification(NotificationType.CinemaCredited, {
          ...CREDITED_PAYLOAD,
          role: 'cast',
        }),
      ),
    );
    await listener.handleNotificationBatchCreated(
      emit(
        makeNotification(NotificationType.CinemaCredited, {
          ...CREDITED_PAYLOAD,
          role: 'other',
        }),
      ),
    );

    const bodies = push.sendToUsers.mock.calls.map(
      (call) => (call[1] as { body: string }).body,
    );
    expect(bodies).toEqual([
      'Ana Films is in the cast of Night',
      'Ana Films is credited on Night',
    ]);
  });

  it('has a Portuguese line for every new key, word for word', () => {
    expect(RICH_PUSH_COPY_PT['push:cinemaAccessGranted.title']).toBe(
      'Tens acesso ao Cinema',
    );
    expect(RICH_PUSH_COPY_PT['push:cinemaAccessGranted.body']).toBe(
      'O Cinema está aberto para ti. Toca para começar a ver.',
    );
    expect(RICH_PUSH_COPY_PT['push:cinemaSubmissionDecided.body']).toBe(
      '{film}: toca para ler a nota da nossa equipa',
    );
    expect(RICH_PUSH_COPY_PT['push:cinemaCredited.body.cast']).toBe(
      '{persona} faz parte do elenco de {film}',
    );
    for (const role of CINEMA_CREDIT_ROLES) {
      expect(
        RICH_PUSH_COPY_PT[`push:cinemaCredited.body.${role}`],
      ).toBeDefined();
    }
  });
});
