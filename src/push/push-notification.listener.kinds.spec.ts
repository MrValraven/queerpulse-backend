import {
  Notification,
  NotificationType,
} from '../notifications/entities/notification.entity';
import type { NotificationKindSpec } from '../notifications/kinds/notification-kind-spec';
import {
  NOTIFICATION_KIND_VALUES,
  NOTIFICATION_KINDS,
  categoryOfKind,
  pushCopyCatalog,
} from '../notifications/kinds/notification-kinds';
import { NotificationPushThrottleService } from '../notifications/notification-push-throttle.service';
import { PushNotificationListener } from './push-notification.listener';
import type { PushPayload } from './push.service';

/**
 * The generic push path read through its interface: one listener, every kind
 * driven by its spec in `src/notifications/kinds/`. The per-kind wording is
 * pinned by `push-notification.listener.spec.ts`; this file pins the rules
 * every kind shares, so a new kind is covered the day its spec entry lands.
 */

const NOTIFICATION_CREATED_AT = new Date('2026-01-15T12:00:00.000Z');

/** Every string field a pushed kind reads, so each kind finds what it needs. */
const PAYLOAD_STRING_KEYS = [
  'area',
  'artistName',
  'book',
  'communityName',
  'communitySlug',
  'conversationId',
  'creditedPersonaName',
  'decision',
  'deepLink',
  'eventSlug',
  'eventTitle',
  'filmTitle',
  'groupId',
  'groupSlug',
  'groupTitle',
  'initiatedBy',
  'invitedAt',
  'itemTitle',
  'landlordName',
  'landlordSlug',
  'listingName',
  'listingRef',
  'listingSlug',
  'listingTitle',
  'mainPersonaName',
  'memberName',
  'mergeOfferGroupId',
  'messageId',
  'personaName',
  'playlistId',
  'playlistName',
  'postId',
  'releaseId',
  'reason',
  'releaseTitle',
  'requestingPersonaName',
  'role',
  'slug',
  'source',
  'spaceName',
  'spaceSlug',
  'subprofileId',
  'subprofileName',
  'subprofileSlugOrHandle',
  'threadSlug',
  'title',
  'excerpt',
  'topicLabel',
  'trackId',
  'trackTitle',
  'actorId',
  'fromUserId',
  'byUserId',
  'voucherId',
  'inviterId',
  'invitedByUserId',
  'authorId',
  'senderId',
  'recipientRole',
  'outcome',
  'queue',
  'seriesId',
] as const;

/** The branch values a kind needs before it pushes at all. */
const PAYLOAD_OVERRIDES: Partial<
  Record<NotificationType, Record<string, unknown>>
> = {
  [NotificationType.HousingListingDecision]: { decision: 'approve' },
  [NotificationType.CinemaSubmissionDecided]: { decision: 'accepted' },
  [NotificationType.CinemaCredited]: { role: 'director' },
};

function fullPayload(type: NotificationType): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  for (const key of PAYLOAD_STRING_KEYS) payload[key] = `${key}-value`;
  payload.invitedAt = '2026-01-01T10:00:00.000Z';
  payload.decision = 'approved';
  return { ...payload, ...PAYLOAD_OVERRIDES[type] };
}

function makeNotification(type: NotificationType): Notification {
  return {
    id: 'notification-1',
    userId: 'recipient-1',
    type,
    payload: fullPayload(type),
    read: false,
    bundleKey: null,
    otherActorCount: 0,
    createdAt: NOTIFICATION_CREATED_AT,
  };
}

/** A throttle that suppresses nobody. */
function passThroughThrottle(): NotificationPushThrottleService {
  const throttle = new NotificationPushThrottleService();
  jest
    .spyOn(throttle, 'allowedRecipients')
    .mockImplementation((userIds: string[]) => userIds);
  return throttle;
}

function build(disabledCategories: readonly string[] = []) {
  const previewPrivacy = {
    sendSplitByPreviewPreference: jest
      .fn<Promise<void>, [string[], PushPayload]>()
      .mockResolvedValue(undefined),
    sendGenericByLanguage: jest
      .fn<Promise<void>, [string[], PushPayload]>()
      .mockResolvedValue(undefined),
  };
  const notificationPreferences = {
    recipientsPushEnabled: jest
      .fn()
      .mockImplementation((userIds: string[], category: string) =>
        Promise.resolve(disabledCategories.includes(category) ? [] : userIds),
      ),
  };
  const listener = new PushNotificationListener(
    {
      findOne: jest.fn().mockResolvedValue({
        userId: 'actor-1',
        slug: 'ana',
        firstName: 'Ana',
        lastName: 'Silva',
        avatarUrl: null,
        photoVisible: false,
      }),
    } as never,
    previewPrivacy as never,
    notificationPreferences as never,
    {
      recipientsOutsideQuietHours: jest
        .fn()
        .mockImplementation((userIds: string[]) => Promise.resolve(userIds)),
    } as never,
    {
      eligibleMessagePushRecipientUserIds: jest
        .fn()
        .mockResolvedValue(new Set<string>()),
    } as never,
    { findOne: jest.fn().mockResolvedValue(null) } as never,
    {
      query: jest
        .fn()
        .mockImplementation((_sql: string, parameters: [string[]]) =>
          Promise.resolve(parameters[0].map((user_id) => ({ user_id }))),
        ),
    } as never,
    passThroughThrottle(),
    { kindForSlug: jest.fn().mockResolvedValue(null) } as never,
  );
  return { listener, previewPrivacy, notificationPreferences };
}

async function emit(
  listener: PushNotificationListener,
  type: NotificationType,
): Promise<void> {
  const notification = makeNotification(type);
  await listener.handleNotificationBatchCreated({
    userIds: ['recipient-1'],
    type,
    payload: notification.payload,
    actorId: 'actor-1',
    notification,
  });
}

function pushOf(type: NotificationType): NotificationKindSpec['push'] {
  return NOTIFICATION_KINDS[type].push;
}

const KINDS_WITH_A_PUSH = NOTIFICATION_KIND_VALUES.filter((type) => {
  const push = pushOf(type);
  return push !== null && push !== 'elsewhere';
});
const KINDS_WITHOUT_A_PUSH = NOTIFICATION_KIND_VALUES.filter(
  (type) => !KINDS_WITH_A_PUSH.includes(type),
);

describe('PushNotificationListener generic push path', () => {
  it.each(KINDS_WITHOUT_A_PUSH)(
    'sends nothing for %s, whose spec has no push here',
    async (type) => {
      const { listener, previewPrivacy } = build();
      await emit(listener, type);
      expect(
        previewPrivacy.sendSplitByPreviewPreference,
      ).not.toHaveBeenCalled();
      expect(previewPrivacy.sendGenericByLanguage).not.toHaveBeenCalled();
    },
  );

  it.each(KINDS_WITH_A_PUSH)(
    'sends %s with catalog keys and their English text',
    async (type) => {
      const { listener, previewPrivacy } = build();
      await emit(listener, type);
      const sendCalls: [string[], PushPayload][] = [
        ...previewPrivacy.sendSplitByPreviewPreference.mock.calls,
        ...previewPrivacy.sendGenericByLanguage.mock.calls,
      ];
      expect(sendCalls).toHaveLength(1);
      const firstSendCall = sendCalls[0];
      if (!firstSendCall) throw new Error(`${type} sent no push`);
      const [recipientIds, payload] = firstSendCall;
      expect(recipientIds).toEqual(['recipient-1']);
      const catalog = pushCopyCatalog();
      const titleKey = payload.l10n?.titleKey ?? '';
      const bodyKey = payload.l10n?.bodyKey ?? '';
      expect(catalog[titleKey]).toBeDefined();
      expect(catalog[bodyKey]).toBeDefined();
    },
  );

  it.each(
    KINDS_WITH_A_PUSH.filter((type) => {
      const push = pushOf(type);
      const isGateSwitchedOff =
        typeof push === 'object' && push !== null && push.gate === 'none';
      return categoryOfKind(type) !== null && !isGateSwitchedOff;
    }),
  )('sends nothing for %s when its category is switched off', async (type) => {
    const category = categoryOfKind(type);
    const { listener, previewPrivacy } = build(category ? [category] : []);
    await emit(listener, type);
    expect(previewPrivacy.sendSplitByPreviewPreference).not.toHaveBeenCalled();
    expect(previewPrivacy.sendGenericByLanguage).not.toHaveBeenCalled();
  });

  it('gates the security sign-in push on nothing and sends it by language', async () => {
    const { listener, previewPrivacy, notificationPreferences } = build();
    await emit(listener, NotificationType.SecurityNewSignIn);
    expect(
      notificationPreferences.recipientsPushEnabled,
    ).not.toHaveBeenCalled();
    expect(previewPrivacy.sendGenericByLanguage).toHaveBeenCalledTimes(1);
    expect(previewPrivacy.sendSplitByPreviewPreference).not.toHaveBeenCalled();
  });
});
