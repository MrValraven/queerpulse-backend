import { Notification, NotificationType } from './entities/notification.entity';
import { bundleKeyFor } from './notification-bundling';
import {
  ALWAYS_DELIVERED_NOTIFICATION_TYPES,
  NotificationPreferenceCategory,
  categoryForType,
} from './notification-preferences';
import { ACTOR_PAYLOAD_KEY, toClientPayload } from './notification-response';

const CINEMA_TYPES = [
  NotificationType.CinemaAccessGranted,
  NotificationType.CinemaSubmissionDecided,
  NotificationType.CinemaCredited,
];

function notificationRow(
  type: NotificationType,
  payload: Record<string, unknown>,
): Notification {
  return {
    id: 'notification-1',
    userId: 'recipient-1',
    type,
    payload,
    read: false,
    createdAt: new Date('2026-11-30T09:00:00.000Z'),
    bundleKey: null,
    otherActorCount: 0,
  };
}

describe('Cinema notification types', () => {
  it('stores the labels the enum migration adds', () => {
    expect(NotificationType.CinemaAccessGranted).toBe('cinema_access_granted');
    expect(NotificationType.CinemaSubmissionDecided).toBe(
      'cinema_submission_decided',
    );
    expect(NotificationType.CinemaCredited).toBe('cinema_credited');
  });

  it('always delivers the two decisions and puts credits behind Personas', () => {
    expect(ALWAYS_DELIVERED_NOTIFICATION_TYPES).toEqual(
      expect.arrayContaining([
        NotificationType.CinemaAccessGranted,
        NotificationType.CinemaSubmissionDecided,
      ]),
    );
    expect(categoryForType(NotificationType.CinemaCredited)).toBe(
      NotificationPreferenceCategory.Personas,
    );
  });

  it('names no actor and never bundles', () => {
    for (const type of CINEMA_TYPES) {
      expect(ACTOR_PAYLOAD_KEY[type]).toBeUndefined();
      expect(
        bundleKeyFor(type, {
          creditId: 'c-1',
          submissionId: 's-1',
          subprofileId: 'p-1',
        }),
      ).toBeNull();
    }
  });

  it('hands the client only the allowlisted keys', () => {
    expect(
      toClientPayload(
        notificationRow(NotificationType.CinemaCredited, {
          creditId: 'c-1',
          titleSlug: 'night',
          filmTitle: 'Night',
          role: 'director',
          subprofileId: 'p-1',
          personaName: 'Ana Films',
        }),
      ),
    ).toEqual({
      creditId: 'c-1',
      titleSlug: 'night',
      filmTitle: 'Night',
      role: 'director',
      personaName: 'Ana Films',
    });
    expect(
      toClientPayload(
        notificationRow(NotificationType.CinemaSubmissionDecided, {
          submissionId: 's-1',
          filmTitle: 'Night',
          decision: 'declined',
        }),
      ),
    ).toEqual({
      submissionId: 's-1',
      filmTitle: 'Night',
      decision: 'declined',
    });
  });
});
