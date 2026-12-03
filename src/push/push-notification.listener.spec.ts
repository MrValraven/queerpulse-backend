import {
  Notification,
  NotificationType,
} from '../notifications/entities/notification.entity';
import { CommunityKind } from '../communities/entities/community.entity';
import { NotificationBatchCreatedEvent } from '../notifications/notification.events';
import { NotificationPushThrottleService } from '../notifications/notification-push-throttle.service';
import {
  PUSH_FATIGUE_WINDOW_MS,
  PushNotificationListener,
} from './push-notification.listener';
import { GENERIC_PUSH_COPY } from './generic-push-copy';
import { PushPayload } from './push.service';

const NOTIFICATION_CREATED_AT = new Date('2026-01-15T12:00:00.000Z');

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
    createdAt: NOTIFICATION_CREATED_AT,
  };
}

/** A throttle that suppresses nobody, for tests about other rules. */
function passThroughThrottle(): NotificationPushThrottleService {
  const throttle = new NotificationPushThrottleService();
  jest
    .spyOn(throttle, 'allowedRecipients')
    .mockImplementation((userIds: string[]) => userIds);
  return throttle;
}

function build(opts: {
  // Which categories are DISABLED for the recipients (empty = everything on).
  pushDisabledCategories?: string[];
  // Recipients currently inside their quiet-hours window (empty = nobody).
  quietUserIds?: string[];
  // The actor profile `resolveActor` finds (undefined = no matching profile).
  actorProfile?: {
    userId: string;
    firstName: string;
    lastName: string;
    slug: string;
    avatarUrl: string | null;
    photoVisible: boolean;
  } | null;
  // PRD-336: the user ids `PushMessageListener.eligibleMessagePushRecipientUserIds`
  // reports as already covered by its own merged message push (empty = nobody
  // covered, matching every pre-PRD-336 test's expectation that `pushMention`
  // always sends).
  messagePushCoveredUserIds?: string[];
  // PRD-423: the conversation row a message mention's `conversationId`
  // resolves to (undefined = none found, which reads as full names).
  conversationRow?: {
    id: string;
    eventMatchGroupId: string | null;
    isGoTogetherChat?: boolean;
  };
  // PRD-512: the push fatigue throttle. Absent passes every recipient, so
  // the tests that emit one subject twice measure only their own rule.
  pushThrottle?: NotificationPushThrottleService;
  // Book clubs: the kind `CommunityKindLookupService.kindForSlug` resolves for
  // any slug (absent = null, a slug no community has any more).
  communityKind?: CommunityKind | null;
}) {
  const profilesRepo = {
    findOne: jest.fn().mockResolvedValue(opts.actorProfile ?? null),
  };
  // Stands in for `PushPreviewPrivacyService`, which every handler sends
  // through (ID-13, and `pushSecurityNewSignIn` too since PRD-325).
  // `sendSplitByPreviewPreference` delegates to `sendToUsers`, which is the
  // real service's behaviour for a recipient who has previews SHOWN, the case
  // every assertion below is about. The split is covered in
  // `push-preview-privacy.service.spec.ts`.
  const push = {
    sendToUsers: jest.fn().mockResolvedValue(undefined),
    sendSplitByPreviewPreference: jest.fn(),
    sendGenericByLanguage: jest.fn(),
  };
  // `pushSecurityNewSignIn` sends its fixed copy through the language-aware
  // send (PRD-325); for an English recipient that is the payload unchanged.
  push.sendGenericByLanguage.mockImplementation(
    async (userIds: string[], payload: unknown): Promise<void> => {
      await push.sendToUsers(userIds, payload);
    },
  );
  // The real split AWAITS its sends and rethrows the first fault, so the stub
  // has to propagate too. Dropping the returned promise on the floor turned a
  // primed rejection into an unhandled rejection that killed the worker
  // instead of reaching the listener's own best-effort catch.
  push.sendSplitByPreviewPreference.mockImplementation(
    async (userIds: string[], payload: unknown): Promise<void> => {
      await push.sendToUsers(userIds, payload);
    },
  );
  // Echoes back whichever of the input userIds are still enabled — in the
  // real service this is one batched `IN (...)` query for the whole list, not
  // one call per recipient (that's exactly the N+1 this listener now avoids).
  const notificationPreferences = {
    recipientsPushEnabled: jest
      .fn()
      .mockImplementation((userIds: string[], category: string) =>
        Promise.resolve(
          (opts.pushDisabledCategories ?? []).includes(category) ? [] : userIds,
        ),
      ),
  };
  // Quiet hours: by default nobody is inside a window, so every recipient
  // stays audible and these tests measure only what they mean to measure.
  const notificationDelivery = {
    recipientsOutsideQuietHours: jest
      .fn()
      .mockImplementation((userIds: string[]) =>
        Promise.resolve(
          userIds.filter(
            (userId) => !(opts.quietUserIds ?? []).includes(userId),
          ),
        ),
      ),
  };
  const pushMessageListener = {
    eligibleMessagePushRecipientUserIds: jest
      .fn()
      .mockResolvedValue(new Set(opts.messagePushCoveredUserIds ?? [])),
  };
  const conversationsRepo = {
    findOne: jest.fn().mockResolvedValue(opts.conversationRow ?? null),
  };
  // The once-per-artist-per-UTC-day claim: by default every recipient it is
  // asked about is claimed (nobody has been pushed today).
  const notificationRows = {
    query: jest
      .fn()
      .mockImplementation((_sql: string, parameters: [string[]]) =>
        Promise.resolve(parameters[0].map((user_id) => ({ user_id }))),
      ),
  };
  const communityKinds = {
    kindForSlug: jest.fn().mockResolvedValue(opts.communityKind ?? null),
  };
  const listener = new PushNotificationListener(
    profilesRepo as never,
    push as never,
    notificationPreferences as never,
    notificationDelivery as never,
    pushMessageListener as never,
    conversationsRepo as never,
    notificationRows as never,
    opts.pushThrottle ?? passThroughThrottle(),
    communityKinds as never,
  );
  return {
    listener,
    communityKinds,
    notificationRows,
    push,
    notificationPreferences,
    notificationDelivery,
    profilesRepo,
    pushMessageListener,
    conversationsRepo,
  };
}

function emit(
  notification: Notification,
  userIds: string[] = ['recipient-1'],
): NotificationBatchCreatedEvent {
  return {
    userIds,
    type: notification.type,
    payload: notification.payload,
    actorId: null,
    notification,
  };
}

const ACTOR = {
  userId: 'actor-1',
  firstName: 'Ana',
  lastName: 'Silva',
  slug: 'ana-silva',
  avatarUrl: 'https://lh3.googleusercontent.com/a/ana.png',
  photoVisible: true,
};

describe('PushNotificationListener', () => {
  // PRD-512: one buzz per bundled subject per fatigue window; the in-app row
  // is never touched here.
  describe('push fatigue cap', () => {
    const forumReply = makeNotification(NotificationType.ForumReply, {
      threadSlug: 'busy-thread',
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it('pushes a recipient once per busy thread inside the window', async () => {
      const { listener, push } = build({
        actorProfile: ACTOR,
        pushThrottle: new NotificationPushThrottleService(),
      });

      await listener.handleNotificationBatchCreated(emit(forumReply));
      await listener.handleNotificationBatchCreated(emit(forumReply));

      expect(push.sendToUsers).toHaveBeenCalledTimes(1);
    });

    it('pushes again once the window has passed', async () => {
      jest.useFakeTimers({ now: NOTIFICATION_CREATED_AT });
      const { listener, push } = build({
        actorProfile: ACTOR,
        pushThrottle: new NotificationPushThrottleService(),
      });

      await listener.handleNotificationBatchCreated(emit(forumReply));
      jest.setSystemTime(
        NOTIFICATION_CREATED_AT.getTime() + PUSH_FATIGUE_WINDOW_MS,
      );
      await listener.handleNotificationBatchCreated(emit(forumReply));

      expect(push.sendToUsers).toHaveBeenCalledTimes(2);
    });

    it('keeps separate threads apart', async () => {
      const { listener, push } = build({
        actorProfile: ACTOR,
        pushThrottle: new NotificationPushThrottleService(),
      });

      await listener.handleNotificationBatchCreated(emit(forumReply));
      await listener.handleNotificationBatchCreated(
        emit(
          makeNotification(NotificationType.ForumReply, {
            threadSlug: 'another-thread',
          }),
        ),
      );

      expect(push.sendToUsers).toHaveBeenCalledTimes(2);
    });

    it('never throttles a type with no bundled subject', async () => {
      const { listener, push } = build({
        actorProfile: ACTOR,
        pushThrottle: new NotificationPushThrottleService(),
      });
      const request = makeNotification(NotificationType.ConnectionRequest);

      await listener.handleNotificationBatchCreated(emit(request));
      await listener.handleNotificationBatchCreated(emit(request));

      expect(push.sendToUsers).toHaveBeenCalledTimes(2);
    });
  });

  it('pushes a ConnectionRequest: Connections-gated, correct l10n keys + data.url', async () => {
    const { listener, push, notificationPreferences } = build({
      actorProfile: ACTOR,
    });
    await listener.handleNotificationBatchCreated(
      emit(
        makeNotification(NotificationType.ConnectionRequest, {
          connectionId: 'c1',
          fromUserId: 'actor-1',
        }),
      ),
    );
    // Gated on the Connections category.
    expect(notificationPreferences.recipientsPushEnabled).toHaveBeenCalledWith(
      ['recipient-1'],
      'connections',
    );
    expect(push.sendToUsers).toHaveBeenCalledTimes(1);
    const [userIds, payload] = push.sendToUsers.mock.calls[0] as [
      string[],
      PushPayload,
    ];
    expect(userIds).toEqual(['recipient-1']);
    expect(payload.l10n).toEqual({
      titleKey: 'push:connection.request.title',
      bodyKey: 'push:connection.request.body',
      params: { name: 'Ana Silva' },
    });
    // Deep-links to the actor's profile; carries the public https avatar icon.
    expect(payload.data.url).toBe('/members/ana-silva');
    expect(payload.icon).toBe('https://lh3.googleusercontent.com/a/ana.png');
    // English fallback is always set for iOS / missing catalog.
    expect(payload.title).toBe('New connection request');
    expect(payload.body).toBe('Ana Silva wants to connect with you.');
    // The notification's own createdAt, not delivery time.
    expect(payload.timestamp).toBe(NOTIFICATION_CREATED_AT.getTime());
  });

  it('does not push a ConnectionRequest when the Connections category is off', async () => {
    const { listener, push } = build({
      actorProfile: ACTOR,
      pushDisabledCategories: ['connections'],
    });
    await listener.handleNotificationBatchCreated(
      emit(
        makeNotification(NotificationType.ConnectionRequest, {
          fromUserId: 'actor-1',
        }),
      ),
    );
    expect(push.sendToUsers).not.toHaveBeenCalled();
  });

  it('pushes a Mention gated on the Mentions category, deep-linking the thread', async () => {
    const { listener, push, notificationPreferences } = build({
      actorProfile: ACTOR,
    });
    await listener.handleNotificationBatchCreated(
      emit(
        makeNotification(NotificationType.Mention, {
          actorId: 'actor-1',
          source: 'forum',
          threadSlug: 'trans-joy',
        }),
      ),
    );
    expect(notificationPreferences.recipientsPushEnabled).toHaveBeenCalledWith(
      ['recipient-1'],
      'mentions',
    );
    const [, payload] = push.sendToUsers.mock.calls[0] as [
      string[],
      PushPayload,
    ];
    expect(payload.l10n?.titleKey).toBe('push:mention.title');
    expect(payload.data.url).toBe('/thread/trans-joy');
    expect(payload.timestamp).toBe(NOTIFICATION_CREATED_AT.getTime());
  });

  // PRD-222. The push has to open the same thing the bell row opens, for every
  // source a mention can be written from, so `/notifications` is only ever the
  // fallback for a payload with nothing to open.
  it('deep-links a community-post Mention to the post permalink', async () => {
    const { listener, push } = build({ actorProfile: ACTOR });
    await listener.handleNotificationBatchCreated(
      emit(
        makeNotification(NotificationType.Mention, {
          actorId: 'actor-1',
          source: 'community',
          communitySlug: 'trans-joy',
          postId: 'post-7',
        }),
      ),
    );
    const [, payload] = push.sendToUsers.mock.calls[0] as [
      string[],
      PushPayload,
    ];
    expect(payload.data.url).toBe('/community/trans-joy/post/post-7');
  });

  it('falls back to the community page for a community Mention with no post id', async () => {
    const { listener, push } = build({ actorProfile: ACTOR });
    await listener.handleNotificationBatchCreated(
      emit(
        makeNotification(NotificationType.Mention, {
          actorId: 'actor-1',
          source: 'community',
          communitySlug: 'trans-joy',
        }),
      ),
    );
    const [, payload] = push.sendToUsers.mock.calls[0] as [
      string[],
      PushPayload,
    ];
    expect(payload.data.url).toBe('/community/trans-joy');
  });

  // Book clubs: a push about a community holds only its slug, so the link
  // prefix and `l10n.communityKind` come from the kind lookup.
  describe('book club links and copy variant', () => {
    const sentPayload = (push: { sendToUsers: jest.Mock }): PushPayload => {
      const [, payload] = push.sendToUsers.mock.calls[0] as [
        string[],
        PushPayload,
      ];
      return payload;
    };

    it('opens a book club post from a mention push at its book club permalink', async () => {
      const { listener, push, communityKinds } = build({
        actorProfile: ACTOR,
        communityKind: CommunityKind.BookClub,
      });
      await listener.handleNotificationBatchCreated(
        emit(
          makeNotification(NotificationType.Mention, {
            actorId: 'actor-1',
            source: 'community',
            communitySlug: 'club',
            postId: 'post-7',
          }),
        ),
      );
      expect(communityKinds.kindForSlug).toHaveBeenCalledWith('club');
      expect(sentPayload(push).data.url).toBe('/book-club/club/post/post-7');
    });

    it('falls back to the community path when the slug no longer resolves', async () => {
      const { listener, push, communityKinds } = build({
        actorProfile: ACTOR,
        communityKind: null,
      });
      await listener.handleNotificationBatchCreated(
        emit(
          makeNotification(NotificationType.Mention, {
            actorId: 'actor-1',
            source: 'community',
            communitySlug: 'trans-joy',
            postId: 'post-7',
          }),
        ),
      );
      expect(communityKinds.kindForSlug).toHaveBeenCalledWith('trans-joy');
      expect(sentPayload(push).data.url).toBe(
        '/community/trans-joy/post/post-7',
      );
    });

    it('sends a support offer for a book club to its book club mod tools', async () => {
      const { listener, push } = build({
        communityKind: CommunityKind.BookClub,
      });
      await listener.handleNotificationBatchCreated(
        emit(
          makeNotification(NotificationType.CommunitySupportOffered, {
            communityName: 'Night Readers',
            communitySlug: 'club',
          }),
        ),
      );
      expect(sentPayload(push).data.url).toBe(
        '/book-club/club?tab=modtools&mod=support',
      );
    });

    it('opens an approved reading group proposal at its book club', async () => {
      const { listener, push } = build({
        communityKind: CommunityKind.BookClub,
      });
      await listener.handleNotificationBatchCreated(
        emit(
          makeNotification(NotificationType.ReadingGroupProposalDecided, {
            decision: 'approved',
            book: 'Maurice',
            communitySlug: 'new-club',
          }),
        ),
      );
      expect(sentPayload(push).data.url).toBe('/book-club/new-club');
    });

    it('opens an ownership offer for a book club at the book club', async () => {
      const { listener, push } = build({
        actorProfile: ACTOR,
        communityKind: CommunityKind.BookClub,
      });
      await listener.handleNotificationBatchCreated(
        emit(
          makeNotification(NotificationType.CommunityOwnershipOffered, {
            actorId: 'actor-1',
            communityName: 'Night Readers',
            communitySlug: 'club',
          }),
        ),
      );
      expect(sentPayload(push).data.url).toBe('/book-club/club');
    });

    it('looks no kind up for a push with no community slug', async () => {
      const { listener, push, communityKinds } = build({
        actorProfile: ACTOR,
        communityKind: CommunityKind.BookClub,
      });
      await listener.handleNotificationBatchCreated(
        emit(
          makeNotification(NotificationType.CommunityOwnershipOffered, {
            actorId: 'actor-1',
            communityName: 'Night Readers',
          }),
        ),
      );
      expect(communityKinds.kindForSlug).not.toHaveBeenCalled();
      expect(sentPayload(push).data.url).toBe('/communities');
      expect(sentPayload(push).l10n?.communityKind).toBeUndefined();
    });

    it('tags a book club push with its kind so the service worker can pick book club copy', async () => {
      const { listener, push } = build({
        communityKind: CommunityKind.BookClub,
      });
      await listener.handleNotificationBatchCreated(
        emit(
          makeNotification(NotificationType.CommunitySupportOffered, {
            communityName: 'Night Readers',
            communitySlug: 'club',
          }),
        ),
      );
      const payload = sentPayload(push);
      expect(payload.l10n?.communityKind).toBe(CommunityKind.BookClub);
      expect(payload.l10n?.titleKey).toBe(
        'push:community.supportOffered.title',
      );
    });

    it('leaves communityKind off when the slug no longer resolves', async () => {
      const { listener, push } = build({ communityKind: null });
      await listener.handleNotificationBatchCreated(
        emit(
          makeNotification(NotificationType.CommunitySupportOffered, {
            communityName: 'Night Readers',
            communitySlug: 'gone',
          }),
        ),
      );
      const payload = sentPayload(push);
      expect(payload.data.url).toBe('/community/gone?tab=modtools&mod=support');
      expect(payload.l10n).not.toHaveProperty('communityKind');
    });
  });

  it('deep-links a message Mention to the conversation and the message', async () => {
    const { listener, push } = build({ actorProfile: ACTOR });
    await listener.handleNotificationBatchCreated(
      emit(
        makeNotification(NotificationType.Mention, {
          actorId: 'actor-1',
          source: 'message',
          conversationId: 'conv-1',
          messageId: 'msg-9',
        }),
      ),
    );
    const [, payload] = push.sendToUsers.mock.calls[0] as [
      string[],
      PushPayload,
    ];
    expect(payload.data.url).toBe('/messages?c=conv-1&m=msg-9');
  });

  it('names the mentioner by first name only inside a matched Go together chat (PRD-423)', async () => {
    const { listener, push, conversationsRepo } = build({
      actorProfile: ACTOR,
      conversationRow: {
        id: 'conv-1',
        eventMatchGroupId: 'group-1',
        isGoTogetherChat: true,
      },
    });
    await listener.handleNotificationBatchCreated(
      emit(
        makeNotification(NotificationType.Mention, {
          actorId: 'actor-1',
          source: 'message',
          conversationId: 'conv-1',
          messageId: 'msg-9',
        }),
      ),
    );
    expect(conversationsRepo.findOne).toHaveBeenCalledWith({
      where: { id: 'conv-1' },
      select: { id: true, isGoTogetherChat: true, eventMatchGroupId: true },
    });
    const [, payload] = push.sendToUsers.mock.calls[0] as [
      string[],
      PushPayload,
    ];
    expect(payload.body).toBe('Ana mentioned you.');
    expect(payload.l10n?.params).toEqual({ name: 'Ana' });
  });

  it('sends no avatar icon for a Go together chat mention (PRD-423)', async () => {
    const { listener, push } = build({
      actorProfile: ACTOR,
      conversationRow: {
        id: 'conv-1',
        eventMatchGroupId: 'group-1',
        isGoTogetherChat: true,
      },
    });
    await listener.handleNotificationBatchCreated(
      emit(
        makeNotification(NotificationType.Mention, {
          actorId: 'actor-1',
          source: 'message',
          conversationId: 'conv-1',
          isGoTogetherChat: true,
        }),
      ),
    );
    const [, payload] = push.sendToUsers.mock.calls[0] as [
      string[],
      PushPayload,
    ];
    expect(payload).not.toHaveProperty('icon');
  });

  it('keeps the first name once the matched group row is gone (PRD-423)', async () => {
    const { listener, push } = build({
      actorProfile: ACTOR,
      conversationRow: {
        id: 'conv-1',
        eventMatchGroupId: null,
        isGoTogetherChat: true,
      },
    });
    await listener.handleNotificationBatchCreated(
      emit(
        makeNotification(NotificationType.Mention, {
          actorId: 'actor-1',
          source: 'message',
          conversationId: 'conv-1',
        }),
      ),
    );
    const [, payload] = push.sendToUsers.mock.calls[0] as [
      string[],
      PushPayload,
    ];
    expect(payload.body).toBe('Ana mentioned you.');
  });

  it('keeps the full name for a mention in an ordinary group chat', async () => {
    const { listener, push } = build({
      actorProfile: ACTOR,
      conversationRow: { id: 'conv-1', eventMatchGroupId: null },
    });
    await listener.handleNotificationBatchCreated(
      emit(
        makeNotification(NotificationType.Mention, {
          actorId: 'actor-1',
          source: 'message',
          conversationId: 'conv-1',
        }),
      ),
    );
    const [, payload] = push.sendToUsers.mock.calls[0] as [
      string[],
      PushPayload,
    ];
    expect(payload.body).toBe('Ana Silva mentioned you.');
  });

  it('falls back to the notifications centre when the payload names no destination', async () => {
    const { listener, push } = build({ actorProfile: ACTOR });
    await listener.handleNotificationBatchCreated(
      emit(
        makeNotification(NotificationType.Mention, {
          actorId: 'actor-1',
          source: 'forum',
        }),
      ),
    );
    const [, payload] = push.sendToUsers.mock.calls[0] as [
      string[],
      PushPayload,
    ];
    expect(payload.data.url).toBe('/notifications');
  });

  it('does not push a Mention when the Mentions category is off', async () => {
    const { listener, push } = build({
      actorProfile: ACTOR,
      pushDisabledCategories: ['mentions'],
    });
    await listener.handleNotificationBatchCreated(
      emit(
        makeNotification(NotificationType.Mention, {
          actorId: 'actor-1',
          source: 'forum',
          threadSlug: 'trans-joy',
        }),
      ),
    );
    expect(push.sendToUsers).not.toHaveBeenCalled();
  });

  it('pushes a VouchReceived gated on the Vouches category, deep-linking the voucher', async () => {
    const { listener, push, notificationPreferences } = build({
      actorProfile: { ...ACTOR, slug: 'voucher-x' },
    });
    await listener.handleNotificationBatchCreated(
      emit(
        makeNotification(NotificationType.VouchReceived, {
          voucherId: 'actor-1',
        }),
      ),
    );
    expect(notificationPreferences.recipientsPushEnabled).toHaveBeenCalledWith(
      ['recipient-1'],
      'vouches',
    );
    const [, payload] = push.sendToUsers.mock.calls[0] as [
      string[],
      PushPayload,
    ];
    expect(payload.l10n?.titleKey).toBe('push:vouch.received.title');
    expect(payload.data.url).toBe('/members/voucher-x');
    expect(payload.timestamp).toBe(NOTIFICATION_CREATED_AT.getTime());
  });

  it('pushes a SafeSpaceVouch gated on the Vouches category, naming the voucher + space and deep-linking the space', async () => {
    const { listener, push, notificationPreferences } = build({
      actorProfile: { ...ACTOR, slug: 'voucher-x' },
    });
    await listener.handleNotificationBatchCreated(
      emit(
        makeNotification(NotificationType.SafeSpaceVouch, {
          spaceId: 'space-1',
          spaceName: 'Casa Aberta',
          spaceSlug: 'casa-aberta',
          voucherId: 'actor-1',
        }),
      ),
    );
    // Shares the Vouches category with member vouches.
    expect(notificationPreferences.recipientsPushEnabled).toHaveBeenCalledWith(
      ['recipient-1'],
      'vouches',
    );
    const [userIds, payload] = push.sendToUsers.mock.calls[0] as [
      string[],
      PushPayload,
    ];
    expect(userIds).toEqual(['recipient-1']);
    expect(payload.l10n).toEqual({
      titleKey: 'push:safeSpace.vouch.title',
      bodyKey: 'push:safeSpace.vouch.body',
      params: { name: 'Ana Silva', space: 'Casa Aberta' },
    });
    // Deep-links to the space's detail page via its slug.
    expect(payload.data.url).toBe('/local/directory/casa-aberta');
    // English fallback is always set for iOS / missing catalog.
    expect(payload.title).toBe('New vouch for your safe space');
    expect(payload.body).toBe('Ana Silva vouched for Casa Aberta.');
    expect(payload.timestamp).toBe(NOTIFICATION_CREATED_AT.getTime());
  });

  it('pushes a ListingOwnerOffer to the account profile Places section, where the accept/decline controls live', async () => {
    // Whole-branch-review fix: this route used to deep-link to the public
    // listing page, which carries no accept/decline control at all. The
    // in-app bell notification for the same event already opens the account
    // profile's Places section (`notifications.adapters.ts`'s
    // `listing_owner_offer` branch); this pins the push route to agree with
    // it, regardless of whether the payload carries a `listingSlug`.
    const { listener, push, notificationPreferences, profilesRepo } = build({
      actorProfile: ACTOR,
    });
    await listener.handleNotificationBatchCreated(
      emit(
        // The same payload `ListingOwnerOffersService` writes: the offering
        // admin travels as `actorId`, the type's actor key.
        makeNotification(NotificationType.ListingOwnerOffer, {
          actorId: 'actor-1',
          source: 'listing',
          listingName: 'Lux Café',
          listingSlug: 'lux-cafe',
        }),
      ),
    );
    expect(profilesRepo.findOne).toHaveBeenCalledWith({
      where: { userId: 'actor-1' },
    });
    expect(notificationPreferences.recipientsPushEnabled).toHaveBeenCalledWith(
      ['recipient-1'],
      'listings',
    );
    const [userIds, payload] = push.sendToUsers.mock.calls[0] as [
      string[],
      PushPayload,
    ];
    expect(userIds).toEqual(['recipient-1']);
    expect(payload.data.url).toBe('/account/profile#places');
    expect(payload.l10n).toEqual({
      titleKey: 'push:listingOwnerOffer.title',
      bodyKey: 'push:listingOwnerOffer.body',
      params: { name: 'Ana Silva', listingName: 'Lux Café' },
    });
  });

  it('does not push a SafeSpaceVouch when the Vouches category is off', async () => {
    const { listener, push } = build({
      actorProfile: ACTOR,
      pushDisabledCategories: ['vouches'],
    });
    await listener.handleNotificationBatchCreated(
      emit(
        makeNotification(NotificationType.SafeSpaceVouch, {
          spaceName: 'Casa Aberta',
          spaceSlug: 'casa-aberta',
          voucherId: 'actor-1',
        }),
      ),
    );
    expect(push.sendToUsers).not.toHaveBeenCalled();
  });

  it('renders an anonymous SafeSpaceVouch as "Someone" (no voucherId in payload)', async () => {
    const { listener, push } = build({ actorProfile: ACTOR });
    await listener.handleNotificationBatchCreated(
      emit(
        makeNotification(NotificationType.SafeSpaceVouch, {
          spaceName: 'Casa Aberta',
          spaceSlug: 'casa-aberta',
        }),
      ),
    );
    const [, payload] = push.sendToUsers.mock.calls[0] as [
      string[],
      PushPayload,
    ];
    expect(payload.l10n?.params).toEqual({
      name: 'Someone',
      space: 'Casa Aberta',
    });
    expect(payload.body).toBe('Someone vouched for Casa Aberta.');
    // No resolvable actor -> no avatar icon.
    expect(payload).not.toHaveProperty('icon');
  });

  it('pushes an EventCancelled with NO category gate (always-on) and the event slug/title', async () => {
    const { listener, push, notificationPreferences } = build({});
    await listener.handleNotificationBatchCreated(
      emit(
        makeNotification(NotificationType.EventCancelled, {
          eventId: 'e1',
          eventSlug: 'trivia-night',
          title: 'Trivia Night',
        }),
      ),
    );
    // Always-on: never consults the preference gate.
    expect(
      notificationPreferences.recipientsPushEnabled,
    ).not.toHaveBeenCalled();
    const [, payload] = push.sendToUsers.mock.calls[0] as [
      string[],
      PushPayload,
    ];
    expect(payload.l10n).toEqual({
      titleKey: 'push:event.cancelled.title',
      bodyKey: 'push:event.cancelled.body',
      params: { event: 'Trivia Night' },
    });
    expect(payload.data.url).toBe('/gatherings/trivia-night');
    // No actor for event system pushes -> no icon.
    expect(payload).not.toHaveProperty('icon');
    // The notification's own createdAt, not delivery time.
    expect(payload.timestamp).toBe(NOTIFICATION_CREATED_AT.getTime());
  });

  it('omits the icon when the actor has no public https avatar (storage key)', async () => {
    const { listener, push } = build({
      actorProfile: {
        ...ACTOR,
        avatarUrl: 'avatars/11111111-1111-1111-1111-111111111111/22222222.jpg',
      },
    });
    await listener.handleNotificationBatchCreated(
      emit(
        makeNotification(NotificationType.ConnectionAccepted, {
          byUserId: 'actor-1',
        }),
      ),
    );
    const [, payload] = push.sendToUsers.mock.calls[0] as [
      string[],
      PushPayload,
    ];
    expect(payload).not.toHaveProperty('icon');
  });

  // ENG-412: a member who hid their photo keeps it off every recipient's lock
  // screen, even when the avatar is a public https URL.
  it('omits the icon when the actor has hidden their photo', async () => {
    const { listener, push } = build({
      actorProfile: { ...ACTOR, photoVisible: false },
    });
    await listener.handleNotificationBatchCreated(
      emit(
        makeNotification(NotificationType.ConnectionAccepted, {
          byUserId: 'actor-1',
        }),
      ),
    );
    const [, payload] = push.sendToUsers.mock.calls[0] as [
      string[],
      PushPayload,
    ];
    expect(payload).not.toHaveProperty('icon');
    // The name still reads; only the face is withheld.
    expect(payload.body).toBe('Ana Silva accepted your connection request.');
  });

  // The two load-bearing whitelist exclusions: both already push elsewhere, so
  // handling them here would double-send. They must produce NO push.
  it('does NOT push a NewMessage (already pushed by push.listener.ts)', async () => {
    const { listener, push, notificationPreferences } = build({});
    await listener.handleNotificationBatchCreated(
      emit(
        makeNotification(NotificationType.NewMessage, {
          conversationId: 'conv-1',
        }),
      ),
    );
    expect(push.sendToUsers).not.toHaveBeenCalled();
    expect(
      notificationPreferences.recipientsPushEnabled,
    ).not.toHaveBeenCalled();
  });

  it('does NOT push an EventReminder (already pushed by event-reminders.service.ts)', async () => {
    const { listener, push, notificationPreferences } = build({});
    await listener.handleNotificationBatchCreated(
      emit(
        makeNotification(NotificationType.EventReminder, {
          eventId: 'e1',
          eventSlug: 'trivia-night',
        }),
      ),
    );
    expect(push.sendToUsers).not.toHaveBeenCalled();
    expect(
      notificationPreferences.recipientsPushEnabled,
    ).not.toHaveBeenCalled();
  });

  it('never throws when a resolver fails (best-effort)', async () => {
    const { listener, push } = build({ actorProfile: ACTOR });
    push.sendToUsers.mockRejectedValueOnce(new Error('boom'));
    await expect(
      listener.handleNotificationBatchCreated(
        emit(
          makeNotification(NotificationType.ConnectionRequest, {
            fromUserId: 'actor-1',
          }),
        ),
      ),
    ).resolves.toBeUndefined();
  });

  // The B11 fix: a many-recipient fan-out (e.g. an event update fanned to
  // every RSVP + invite) must collapse to ONE preference query, ONE actor
  // lookup, and ONE `sendToUsers` call — not one of each per recipient.
  it('batches a many-recipient fan-out into one preference query, one actor lookup, and one sendToUsers call', async () => {
    const { listener, push, notificationPreferences, profilesRepo } = build({
      actorProfile: ACTOR,
    });
    const recipientUserIds = ['recipient-1', 'recipient-2', 'recipient-3'];
    await listener.handleNotificationBatchCreated(
      emit(
        makeNotification(NotificationType.Mention, {
          actorId: 'actor-1',
          source: 'forum',
          threadSlug: 'trans-joy',
        }),
        recipientUserIds,
      ),
    );
    expect(notificationPreferences.recipientsPushEnabled).toHaveBeenCalledTimes(
      1,
    );
    expect(notificationPreferences.recipientsPushEnabled).toHaveBeenCalledWith(
      recipientUserIds,
      'mentions',
    );
    expect(profilesRepo.findOne).toHaveBeenCalledTimes(1);
    expect(push.sendToUsers).toHaveBeenCalledTimes(1);
    const [userIds] = push.sendToUsers.mock.calls[0] as [string[], PushPayload];
    expect(userIds).toEqual(recipientUserIds);
  });

  it('an always-on EventUpdated fan-out sends one push to every recipient with no preference query', async () => {
    const { listener, push, notificationPreferences } = build({});
    const recipientUserIds = ['recipient-1', 'recipient-2', 'recipient-3'];
    await listener.handleNotificationBatchCreated(
      emit(
        makeNotification(NotificationType.EventUpdated, {
          eventId: 'e1',
          eventSlug: 'trivia-night',
          title: 'Trivia Night',
        }),
        recipientUserIds,
      ),
    );
    expect(
      notificationPreferences.recipientsPushEnabled,
    ).not.toHaveBeenCalled();
    expect(push.sendToUsers).toHaveBeenCalledTimes(1);
    const [userIds] = push.sendToUsers.mock.calls[0] as [string[], PushPayload];
    expect(userIds).toEqual(recipientUserIds);
  });

  // PRD-334.
  it('pushes a GroupAdded gated on NewMessages, naming the adder and the group, deep-linking the conversation', async () => {
    const { listener, push, notificationPreferences } = build({
      actorProfile: ACTOR,
    });
    await listener.handleNotificationBatchCreated(
      emit(
        makeNotification(NotificationType.GroupAdded, {
          source: 'message',
          conversationId: 'conv-1',
          groupTitle: 'Book club',
          actorId: 'actor-1',
        }),
      ),
    );
    expect(notificationPreferences.recipientsPushEnabled).toHaveBeenCalledWith(
      ['recipient-1'],
      'new_messages',
    );
    expect(push.sendSplitByPreviewPreference).toHaveBeenCalledWith(
      ['recipient-1'],
      expect.anything(),
      GENERIC_PUSH_COPY.notification,
    );
    const [, payload] = push.sendToUsers.mock.calls[0] as [
      string[],
      PushPayload,
    ];
    expect(payload.title).toBe('Added to a group');
    expect(payload.body).toBe('Ana Silva added you to Book club.');
    expect(payload.tag).toBe('notification:notif-1');
    expect(payload.data.url).toBe('/messages?c=conv-1');
    expect(payload.icon).toBe(ACTOR.avatarUrl);
    expect(payload.l10n).toEqual({
      titleKey: 'push:groupAdded.title',
      bodyKey: 'push:groupAdded.body',
      params: { name: 'Ana Silva', group: 'Book club' },
    });
    expect(payload.timestamp).toBe(NOTIFICATION_CREATED_AT.getTime());
  });

  it('drops {group} from a GroupAdded push when the payload has no group title', async () => {
    const { listener, push } = build({ actorProfile: ACTOR });
    await listener.handleNotificationBatchCreated(
      emit(
        makeNotification(NotificationType.GroupAdded, {
          source: 'message',
          conversationId: 'conv-1',
          actorId: 'actor-1',
        }),
      ),
    );
    const [, payload] = push.sendToUsers.mock.calls[0] as [
      string[],
      PushPayload,
    ];
    expect(payload.body).toBe('Ana Silva added you to a group.');
    expect(payload.l10n).toEqual({
      titleKey: 'push:groupAdded.title',
      bodyKey: 'push:groupAdded.bodyUntitled',
      params: { name: 'Ana Silva' },
    });
  });

  it('does not push a GroupAdded when the NewMessages category is off', async () => {
    const { listener, push } = build({
      actorProfile: ACTOR,
      pushDisabledCategories: ['new_messages'],
    });
    await listener.handleNotificationBatchCreated(
      emit(
        makeNotification(NotificationType.GroupAdded, {
          source: 'message',
          conversationId: 'conv-1',
          groupTitle: 'Book club',
          actorId: 'actor-1',
        }),
      ),
    );
    expect(push.sendToUsers).not.toHaveBeenCalled();
  });

  // PRD-353.
  it('pushes a GroupInvite gated on NewMessages, naming the inviter and the group, deep-linking the Requests tab', async () => {
    const { listener, push, notificationPreferences } = build({
      actorProfile: ACTOR,
    });
    await listener.handleNotificationBatchCreated(
      emit(
        makeNotification(NotificationType.GroupInvite, {
          source: 'message',
          conversationId: 'conv-1',
          groupTitle: 'Book club',
          actorId: 'actor-1',
        }),
      ),
    );
    expect(notificationPreferences.recipientsPushEnabled).toHaveBeenCalledWith(
      ['recipient-1'],
      'new_messages',
    );
    expect(push.sendSplitByPreviewPreference).toHaveBeenCalledWith(
      ['recipient-1'],
      expect.anything(),
      GENERIC_PUSH_COPY.notification,
    );
    const [, payload] = push.sendToUsers.mock.calls[0] as [
      string[],
      PushPayload,
    ];
    expect(payload.title).toBe('New group invite');
    expect(payload.body).toBe('Ana Silva invited you to Book club.');
    // Deliberately NOT the conversation itself: the invitee is not yet a
    // participant, and `GET :id/messages` would 403 them.
    expect(payload.data.url).toBe('/messages?tab=requests');
    expect(payload.l10n).toEqual({
      titleKey: 'push:groupInvite.title',
      bodyKey: 'push:groupInvite.body',
      params: { name: 'Ana Silva', group: 'Book club' },
    });
  });

  it('drops {group} from a GroupInvite push when the payload has no group title', async () => {
    const { listener, push } = build({ actorProfile: ACTOR });
    await listener.handleNotificationBatchCreated(
      emit(
        makeNotification(NotificationType.GroupInvite, {
          source: 'message',
          conversationId: 'conv-1',
          actorId: 'actor-1',
        }),
      ),
    );
    const [, payload] = push.sendToUsers.mock.calls[0] as [
      string[],
      PushPayload,
    ];
    expect(payload.body).toBe('Ana Silva invited you to a group.');
    expect(payload.l10n).toEqual({
      titleKey: 'push:groupInvite.title',
      bodyKey: 'push:groupInvite.bodyUntitled',
      params: { name: 'Ana Silva' },
    });
  });

  it('does not push a GroupInvite when the NewMessages category is off', async () => {
    const { listener, push } = build({
      actorProfile: ACTOR,
      pushDisabledCategories: ['new_messages'],
    });
    await listener.handleNotificationBatchCreated(
      emit(
        makeNotification(NotificationType.GroupInvite, {
          source: 'message',
          conversationId: 'conv-1',
          groupTitle: 'Book club',
          actorId: 'actor-1',
        }),
      ),
    );
    expect(push.sendToUsers).not.toHaveBeenCalled();
  });

  // ENG-228.
  it('pushes a SecurityNewSignIn with the service-worker body key and an unchanged English body', async () => {
    const { listener, push } = build({});
    await listener.handleNotificationBatchCreated(
      emit(
        makeNotification(NotificationType.SecurityNewSignIn, {
          source: 'security',
          deviceLabel: 'Safari on iPhone',
        }),
      ),
    );
    const [, payload] = push.sendToUsers.mock.calls[0] as [
      string[],
      PushPayload,
    ];
    expect(payload.body).toBe('A new device signed in to your account.');
    expect(payload.l10n).toEqual({
      titleKey: GENERIC_PUSH_COPY.notification.titleKey,
      bodyKey: 'push:security.newSignIn.body',
    });
    expect(payload.data.url).toBe('/account/sessions');
  });

  describe('group mention fold (PRD-336)', () => {
    it('suppresses the standalone mention push for a recipient already covered by the merged message push', async () => {
      const { listener, push, pushMessageListener } = build({
        actorProfile: ACTOR,
        messagePushCoveredUserIds: ['recipient-1'],
      });
      await listener.handleNotificationBatchCreated(
        emit(
          makeNotification(NotificationType.Mention, {
            actorId: 'actor-1',
            source: 'message',
            conversationId: 'conv-1',
            messageId: 'msg-9',
          }),
        ),
      );
      expect(
        pushMessageListener.eligibleMessagePushRecipientUserIds,
      ).toHaveBeenCalledWith('conv-1', 'actor-1', ['recipient-1']);
      // The recipient is fully covered, so NOTHING is sent for this
      // notification: `PushMessageListener` already sent them one merged,
      // mention-aware push for the identical message.
      expect(push.sendToUsers).not.toHaveBeenCalled();
    });

    it('still sends the standalone mention push for a recipient NOT covered by the merged message push (e.g. a thread mute)', async () => {
      const { listener, push, pushMessageListener } = build({
        actorProfile: ACTOR,
        messagePushCoveredUserIds: [],
      });
      await listener.handleNotificationBatchCreated(
        emit(
          makeNotification(NotificationType.Mention, {
            actorId: 'actor-1',
            source: 'message',
            conversationId: 'conv-1',
            messageId: 'msg-9',
          }),
        ),
      );
      expect(
        pushMessageListener.eligibleMessagePushRecipientUserIds,
      ).toHaveBeenCalledWith('conv-1', 'actor-1', ['recipient-1']);
      expect(push.sendToUsers).toHaveBeenCalledTimes(1);
      const [userIds, payload] = push.sendToUsers.mock.calls[0] as [
        string[],
        PushPayload,
      ];
      expect(userIds).toEqual(['recipient-1']);
      expect(payload.tag).toBe('notification:notif-1');
      expect(payload.l10n?.titleKey).toBe('push:mention.title');
    });

    it('never consults the message-push fold for a non-message-source mention (forum/community)', async () => {
      const { listener, push, pushMessageListener } = build({
        actorProfile: ACTOR,
      });
      await listener.handleNotificationBatchCreated(
        emit(
          makeNotification(NotificationType.Mention, {
            actorId: 'actor-1',
            source: 'forum',
            threadSlug: 'trans-joy',
          }),
        ),
      );
      expect(
        pushMessageListener.eligibleMessagePushRecipientUserIds,
      ).not.toHaveBeenCalled();
      expect(push.sendToUsers).toHaveBeenCalledTimes(1);
    });
  });

  describe('Go together time-sensitive notices (PRD-420)', () => {
    async function pushFor(
      type: NotificationType,
      payload: Record<string, unknown>,
      pushDisabledCategories: string[] = [],
    ) {
      const built = build({ pushDisabledCategories });
      await built.listener.handleNotificationBatchCreated(
        emit(makeNotification(type, payload)),
      );
      const splitCalls = built.push.sendSplitByPreviewPreference.mock.calls as [
        string[],
        PushPayload,
        unknown,
      ][];
      const sentCall = (): [string[], PushPayload, unknown] => {
        const [firstCall] = splitCalls;
        if (!firstCall) throw new Error('No push was sent');
        return firstCall;
      };
      return { ...built, sentCall };
    }

    it('pushes a member-left notice carrying a merge offer, gated on EventReminders, naming nobody', async () => {
      const { sentCall, notificationPreferences } = await pushFor(
        NotificationType.GoTogetherMemberLeft,
        {
          eventId: 'e1',
          eventSlug: 'pride-picnic',
          eventTitle: 'Pride picnic',
          groupId: 'group-1',
          mergeOfferGroupId: 'group-2',
        },
      );

      expect(
        notificationPreferences.recipientsPushEnabled,
      ).toHaveBeenCalledWith(['recipient-1'], 'event_reminders');
      const [userIds, payload, genericCopy] = sentCall();
      expect(userIds).toEqual(['recipient-1']);
      expect(payload.title).toBe('Go together');
      expect(payload.body).toBe(
        'Someone left your group. Another group has room for you',
      );
      expect(payload.l10n).toEqual({
        titleKey: 'push:goTogether.memberLeft.title',
        bodyKey: 'push:goTogether.memberLeft.bodyMergeOffer',
        params: {},
      });
      expect(payload.data.url).toBe('/gatherings/pride-picnic');
      expect(payload.body).not.toContain('Pride picnic');
      expect(payload).not.toHaveProperty('icon');
      expect(payload.timestamp).toBe(NOTIFICATION_CREATED_AT.getTime());
      expect(genericCopy).toBe(GENERIC_PUSH_COPY.notification);
    });

    it('uses the plain member-left body when no group had room', async () => {
      const { sentCall } = await pushFor(
        NotificationType.GoTogetherMemberLeft,
        { eventSlug: 'pride-picnic', mergeOfferGroupId: null },
      );

      const [, payload] = sentCall();
      expect(payload.body).toBe('Someone left your group for an event');
      expect(payload.l10n?.bodyKey).toBe('push:goTogether.memberLeft.body');
    });

    it('does not push a member-left notice when EventReminders is off', async () => {
      const { push } = await pushFor(
        NotificationType.GoTogetherMemberLeft,
        { eventSlug: 'pride-picnic', mergeOfferGroupId: 'group-2' },
        ['event_reminders'],
      );

      expect(push.sendToUsers).not.toHaveBeenCalled();
    });

    it('pushes the unmatched notice with a body for a later pass and one for the final pass', async () => {
      const ongoing = await pushFor(NotificationType.GoTogetherUnmatched, {
        eventSlug: 'pride-picnic',
        isFinal: false,
      });
      const final = await pushFor(NotificationType.GoTogetherUnmatched, {
        isFinal: true,
      });

      const [, ongoingPayload] = ongoing.sentCall();
      expect(ongoingPayload.body).toBe(
        "We couldn't find a group for you yet. We'll keep looking",
      );
      expect(ongoingPayload.l10n).toEqual({
        titleKey: 'push:goTogether.unmatched.title',
        bodyKey: 'push:goTogether.unmatched.body',
        params: {},
      });
      expect(ongoingPayload.data.url).toBe('/gatherings/pride-picnic');
      const [, finalPayload] = final.sentCall();
      expect(finalPayload.body).toBe(
        "We weren't able to place you in a group this time",
      );
      expect(finalPayload.l10n?.bodyKey).toBe(
        'push:goTogether.unmatched.bodyFinal',
      );
      expect(finalPayload.data.url).toBe('/notifications');
    });

    it('uses its own body when the host switched Go together off', async () => {
      const { sentCall } = await pushFor(NotificationType.GoTogetherUnmatched, {
        eventSlug: 'pride-picnic',
        isFinal: true,
        reason: 'hostSwitchedOff',
      });

      const [, payload] = sentCall();
      expect(payload.body).toBe(
        'The host switched Go together off for this event',
      );
      expect(payload.l10n?.bodyKey).toBe(
        'push:goTogether.unmatched.bodyHostSwitchedOff',
      );
      expect(payload.data.url).toBe('/gatherings/pride-picnic');
    });

    it('pushes the meet-again prompt to that group feedback page', async () => {
      const { sentCall, notificationPreferences } = await pushFor(
        NotificationType.GoTogetherMeetAgain,
        { eventSlug: 'pride-picnic', groupId: 'group-1' },
      );

      expect(
        notificationPreferences.recipientsPushEnabled,
      ).toHaveBeenCalledWith(['recipient-1'], 'event_reminders');
      const [, payload] = sentCall();
      expect(payload.body).toBe('Want to meet your group again?');
      expect(payload.l10n).toEqual({
        titleKey: 'push:goTogether.meetAgain.title',
        bodyKey: 'push:goTogether.meetAgain.body',
        params: {},
      });
      expect(payload.data.url).toBe('/go-together/feedback/group-1');
    });

    it('falls back to the notifications centre for a meet-again row with no group', async () => {
      const { sentCall } = await pushFor(
        NotificationType.GoTogetherMeetAgain,
        {},
      );

      const [, payload] = sentCall();
      expect(payload.data.url).toBe('/notifications');
    });

    it('pushes a fresh pair invite as a new ask stamped with the row time', async () => {
      const { sentCall } = await pushFor(
        NotificationType.GoTogetherPairInvite,
        { eventSlug: 'pride-picnic', actorId: 'actor-1' },
      );

      const [, payload] = sentCall();
      expect(payload.body).toMatch(/ wants to go to an event together$/);
      expect(payload.l10n?.bodyKey).toBe('push:goTogether.pairInvite.body');
      expect(payload.timestamp).toBe(NOTIFICATION_CREATED_AT.getTime());
    });

    // ENG-750: an invite the reconcile sweep woke later says it was sent
    // earlier and carries the time the friend was asked.
    it('pushes a woken pair invite as an earlier ask stamped with the invite time', async () => {
      const invitedAt = '2026-11-28T09:30:00.000Z';
      const { sentCall } = await pushFor(
        NotificationType.GoTogetherPairInvite,
        {
          eventSlug: 'pride-picnic',
          actorId: 'actor-1',
          isWokenInvite: true,
          invitedAt,
        },
      );

      const [, payload] = sentCall();
      expect(payload.body).toMatch(/ asked you to go to an event together$/);
      expect(payload.l10n?.bodyKey).toBe(
        'push:goTogether.pairInvite.bodyEarlier',
      );
      expect(payload.timestamp).toBe(Date.parse(invitedAt));
    });

    it('keeps the row time for a woken invite whose invite time is unreadable', async () => {
      const { sentCall } = await pushFor(
        NotificationType.GoTogetherPairInvite,
        { eventSlug: 'pride-picnic', isWokenInvite: true, invitedAt: 'soon' },
      );

      const [, payload] = sentCall();
      expect(payload.l10n?.bodyKey).toBe(
        'push:goTogether.pairInvite.bodyEarlier',
      );
      expect(payload.timestamp).toBe(NOTIFICATION_CREATED_AT.getTime());
    });
  });

  // PRD-463: a moderator took a published listing down. The push says it came
  // off the board and sends the poster to the notifications centre, where the
  // moderator's reason is.
  it('pushes a hidden GroupListingDecided with its own copy and l10n keys', async () => {
    const { listener, push } = build({});
    await listener.handleNotificationBatchCreated(
      emit(
        makeNotification(NotificationType.GroupListingDecided, {
          source: 'housing_group',
          decision: 'hidden',
          groupSlug: 'sao-bento-flatshares',
          groupName: 'Sao Bento flatshares',
          listingTitle: 'Sunny room off Rua da Bica',
          reason: 'The listing asks for a broker fee.',
        }),
      ),
    );

    expect(push.sendToUsers).toHaveBeenCalledTimes(1);
    const [userIds, payload] = push.sendToUsers.mock.calls[0] as [
      string[],
      PushPayload,
    ];
    expect(userIds).toEqual(['recipient-1']);
    expect(payload.title).toBe('About your listing');
    expect(payload.body).toBe(
      "Sunny room off Rua da Bica was taken off the group's board. Tap to read why.",
    );
    expect(payload.l10n).toEqual({
      titleKey: 'push:groupListing.hidden.title',
      bodyKey: 'push:groupListing.hidden.body',
      params: { title: 'Sunny room off Rua da Bica' },
    });
    expect(payload.data.url).toBe('/notifications');
  });

  // Studio v2: a release from a persona the member follows.
  describe('StudioReleasePublished', () => {
    const releasePayload = {
      subprofileName: 'Night Shift',
      subprofileSlugOrHandle: 'night-shift',
      subprofileId: 'persona-1',
      releaseId: 'release-1',
      releaseTitle: 'Lisbon at four',
      releaseType: 'mix',
    };

    it('pushes behind the Personas you follow switch, naming the persona and opening the album', async () => {
      const { listener, push, notificationPreferences, profilesRepo } = build(
        {},
      );
      await listener.handleNotificationBatchCreated(
        emit(
          makeNotification(
            NotificationType.StudioReleasePublished,
            releasePayload,
          ),
        ),
      );

      expect(
        notificationPreferences.recipientsPushEnabled,
      ).toHaveBeenCalledWith(['recipient-1'], 'persona_follows');
      expect(push.sendToUsers).toHaveBeenCalledTimes(1);
      const [userIds, payload] = push.sendToUsers.mock.calls[0] as [
        string[],
        PushPayload,
      ];
      expect(userIds).toEqual(['recipient-1']);
      expect(payload.title).toBe('New from an artist you follow');
      expect(payload.body).toBe('Night Shift released Lisbon at four');
      expect(payload.data.url).toBe('/studio/album?id=release-1');
      expect(payload.l10n).toEqual({
        titleKey: 'push:studioReleasePublished.title',
        bodyKey: 'push:studioReleasePublished.body',
        params: { persona: 'Night Shift', title: 'Lisbon at four' },
      });
      // The persona owner is never looked up, so no face rides along.
      expect(payload.icon).toBeUndefined();
      expect(profilesRepo.findOne).not.toHaveBeenCalled();
      expect(payload.timestamp).toBe(NOTIFICATION_CREATED_AT.getTime());
    });

    describe('once per artist per UTC day', () => {
      const bundledRelease = () => ({
        ...makeNotification(
          NotificationType.StudioReleasePublished,
          releasePayload,
        ),
        bundleKey: 'studio_release_published:persona-1',
      });

      afterEach(() => {
        jest.useRealTimers();
      });

      it('sends the first push of the day and stamps pushed_at in the claim', async () => {
        jest.useFakeTimers({ now: new Date('2026-10-26T15:30:00.000Z') });
        const { listener, push, notificationRows } = build({});

        await listener.handleNotificationBatchCreated(emit(bundledRelease()));

        expect(push.sendToUsers).toHaveBeenCalledTimes(1);
        expect(notificationRows.query).toHaveBeenCalledTimes(1);
        const [sql, parameters] = notificationRows.query.mock.calls[0] as [
          string,
          [string[], string, string, Date],
        ];
        expect(sql).toContain('SET "pushed_at" = now()');
        expect(parameters[0]).toEqual(['recipient-1']);
        expect(parameters[1]).toBe('studio_release_published');
        expect(parameters[2]).toBe('studio_release_published:persona-1');
        expect(parameters[3].toISOString()).toBe('2026-10-26T00:00:00.000Z');
      });

      it('sends no push for a second release the same UTC day', async () => {
        jest.useFakeTimers({ now: new Date('2026-10-26T21:00:00.000Z') });
        const { listener, push, notificationRows } = build({});
        // The claim finds today's earlier stamp and returns nobody.
        notificationRows.query.mockResolvedValueOnce([]);

        await listener.handleNotificationBatchCreated(emit(bundledRelease()));

        expect(notificationRows.query).toHaveBeenCalledTimes(1);
        expect(push.sendToUsers).not.toHaveBeenCalled();
      });

      it('sends again on the next UTC day, claiming against the new day start', async () => {
        const { listener, push, notificationRows } = build({});
        jest.useFakeTimers({ now: new Date('2026-10-26T23:59:00.000Z') });
        await listener.handleNotificationBatchCreated(emit(bundledRelease()));
        jest.setSystemTime(new Date('2026-10-27T00:01:00.000Z'));
        await listener.handleNotificationBatchCreated(emit(bundledRelease()));

        expect(push.sendToUsers).toHaveBeenCalledTimes(2);
        const dayStarts = notificationRows.query.mock.calls.map((call) =>
          (call[1] as [string[], string, string, Date])[3].toISOString(),
        );
        expect(dayStarts).toEqual([
          '2026-10-26T00:00:00.000Z',
          '2026-10-27T00:00:00.000Z',
        ]);
      });

      it('pushes only the recipients the claim returns', async () => {
        const { listener, push, notificationRows } = build({});
        notificationRows.query.mockResolvedValueOnce([{ user_id: 'b' }]);

        await listener.handleNotificationBatchCreated(
          emit(bundledRelease(), ['a', 'b']),
        );

        const [userIds] = push.sendToUsers.mock.calls[0] as [string[]];
        expect(userIds).toEqual(['b']);
      });

      it('skips the claim when the payload names no persona', async () => {
        const { listener, push, notificationRows } = build({});
        await listener.handleNotificationBatchCreated(
          emit(
            makeNotification(NotificationType.StudioReleasePublished, {
              subprofileName: 'Night Shift',
              releaseTitle: 'Lisbon at four',
            }),
          ),
        );
        expect(notificationRows.query).not.toHaveBeenCalled();
        expect(push.sendToUsers).toHaveBeenCalledTimes(1);
      });
    });

    it('sends nothing when Personas you follow is off', async () => {
      const { listener, push } = build({
        pushDisabledCategories: ['persona_follows'],
      });
      await listener.handleNotificationBatchCreated(
        emit(
          makeNotification(
            NotificationType.StudioReleasePublished,
            releasePayload,
          ),
        ),
      );
      expect(push.sendToUsers).not.toHaveBeenCalled();
    });

    it('opens Studio when the payload names no release id', async () => {
      const { listener, push } = build({});
      await listener.handleNotificationBatchCreated(
        emit(
          makeNotification(NotificationType.StudioReleasePublished, {
            subprofileName: 'Night Shift',
            releaseTitle: 'Lisbon at four',
          }),
        ),
      );
      const [, payload] = push.sendToUsers.mock.calls[0] as [
        string[],
        PushPayload,
      ];
      expect(payload.data.url).toBe('/studio');
    });

    it('sends no push when the release title is empty', async () => {
      const { listener, push } = build({});
      await listener.handleNotificationBatchCreated(
        emit(
          makeNotification(NotificationType.StudioReleasePublished, {
            ...releasePayload,
            releaseTitle: '',
          }),
        ),
      );
      expect(push.sendToUsers).not.toHaveBeenCalled();
    });

    it('sends no push when the persona name is empty', async () => {
      const { listener, push } = build({});
      await listener.handleNotificationBatchCreated(
        emit(
          makeNotification(NotificationType.StudioReleasePublished, {
            ...releasePayload,
            subprofileName: '',
          }),
        ),
      );
      expect(push.sendToUsers).not.toHaveBeenCalled();
    });
  });

  // Studio discovery: persona credit requests and acceptances.
  describe('StudioCreditRequested', () => {
    const requestedPayload = {
      creditId: 'credit-1',
      creditedSubprofileId: 'persona-credited',
      creditedPersonaName: 'River Ink',
      creditedPersonaHandle: 'river-ink',
      requestingPersonaName: 'Night Shift',
      requestingPersonaHandle: 'night-shift',
      trackId: 'track-1',
      trackTitle: 'Opening',
      releaseId: 'release-1',
      releaseTitle: 'Lisbon at four',
      role: 'cover-art',
    };

    it('pushes behind the Personas switch and opens the credits inbox', async () => {
      const { listener, push, notificationPreferences, profilesRepo } = build(
        {},
      );
      await listener.handleNotificationBatchCreated(
        emit(
          makeNotification(
            NotificationType.StudioCreditRequested,
            requestedPayload,
          ),
        ),
      );

      expect(
        notificationPreferences.recipientsPushEnabled,
      ).toHaveBeenCalledWith(['recipient-1'], 'personas');
      const [userIds, payload] = push.sendToUsers.mock.calls[0] as [
        string[],
        PushPayload,
      ];
      expect(userIds).toEqual(['recipient-1']);
      expect(payload.title).toBe('New credit request');
      expect(payload.body).toBe('Night Shift credited River Ink on Opening');
      expect(payload.data.url).toBe('/studio/credits');
      expect(payload.l10n).toEqual({
        titleKey: 'push:studioCreditRequested.title',
        bodyKey: 'push:studioCreditRequested.body',
        params: {
          requester: 'Night Shift',
          persona: 'River Ink',
          track: 'Opening',
        },
      });
      // Personas only: no member is looked up, so no face rides along.
      expect(payload.icon).toBeUndefined();
      expect(profilesRepo.findOne).not.toHaveBeenCalled();
    });

    it('sends nothing when Personas is off', async () => {
      const { listener, push } = build({
        pushDisabledCategories: ['personas'],
      });
      await listener.handleNotificationBatchCreated(
        emit(
          makeNotification(
            NotificationType.StudioCreditRequested,
            requestedPayload,
          ),
        ),
      );
      expect(push.sendToUsers).not.toHaveBeenCalled();
    });

    it.each(['requestingPersonaName', 'creditedPersonaName', 'trackTitle'])(
      'sends no push when %s is missing',
      async (missingKey) => {
        const { listener, push } = build({});
        await listener.handleNotificationBatchCreated(
          emit(
            makeNotification(NotificationType.StudioCreditRequested, {
              ...requestedPayload,
              [missingKey]: '',
            }),
          ),
        );
        expect(push.sendToUsers).not.toHaveBeenCalled();
      },
    );
  });

  describe('StudioCreditAccepted', () => {
    const acceptedPayload = {
      creditId: 'credit-1',
      requestingSubprofileId: 'persona-requesting',
      requestingPersonaName: 'Night Shift',
      creditedPersonaName: 'River Ink',
      creditedPersonaHandle: 'river-ink',
      trackId: 'track-1',
      trackTitle: 'Opening',
      releaseId: 'release-1',
      releaseTitle: 'Lisbon at four',
      role: 'cover-art',
    };

    it('pushes behind the Personas switch and opens the track', async () => {
      const { listener, push, notificationPreferences } = build({});
      await listener.handleNotificationBatchCreated(
        emit(
          makeNotification(
            NotificationType.StudioCreditAccepted,
            acceptedPayload,
          ),
        ),
      );

      expect(
        notificationPreferences.recipientsPushEnabled,
      ).toHaveBeenCalledWith(['recipient-1'], 'personas');
      const [, payload] = push.sendToUsers.mock.calls[0] as [
        string[],
        PushPayload,
      ];
      expect(payload.title).toBe('Credit accepted');
      expect(payload.body).toBe('River Ink accepted your credit on Opening');
      expect(payload.data.url).toBe('/studio/track?id=track-1');
      expect(payload.l10n).toEqual({
        titleKey: 'push:studioCreditAccepted.title',
        bodyKey: 'push:studioCreditAccepted.body',
        params: { persona: 'River Ink', track: 'Opening' },
      });
    });

    it('opens the credits inbox when the payload names no track id', async () => {
      const { listener, push } = build({});
      await listener.handleNotificationBatchCreated(
        emit(
          makeNotification(NotificationType.StudioCreditAccepted, {
            creditedPersonaName: 'River Ink',
            trackTitle: 'Opening',
          }),
        ),
      );
      const [, payload] = push.sendToUsers.mock.calls[0] as [
        string[],
        PushPayload,
      ];
      expect(payload.data.url).toBe('/studio/credits');
    });

    it('sends no push when the persona name is missing', async () => {
      const { listener, push } = build({});
      await listener.handleNotificationBatchCreated(
        emit(
          makeNotification(NotificationType.StudioCreditAccepted, {
            ...acceptedPayload,
            creditedPersonaName: '',
          }),
        ),
      );
      expect(push.sendToUsers).not.toHaveBeenCalled();
    });
  });

  // Studio landing page: the access grant and the two preview notices.
  describe('Studio landing page', () => {
    const requestedPayload = {
      previewId: 'preview-1',
      subprofileId: 'persona-1',
      personaName: 'Night Shift',
      trackTitle: 'Opening',
    };
    const livePayload = {
      previewId: 'preview-1',
      subprofileId: 'persona-1',
      mainPersonaName: 'Night Shift',
      trackTitle: 'Opening',
    };

    it('pushes the grant notice to every recipient with no category gate, opening Studio', async () => {
      const { listener, push, notificationPreferences } = build({
        pushDisabledCategories: ['personas'],
      });
      await listener.handleNotificationBatchCreated(
        emit(makeNotification(NotificationType.StudioAccessGranted, {}), [
          'member-1',
        ]),
      );

      expect(
        notificationPreferences.recipientsPushEnabled,
      ).not.toHaveBeenCalled();
      expect(push.sendSplitByPreviewPreference).toHaveBeenCalledWith(
        ['member-1'],
        expect.objectContaining({
          title: 'You have Studio access',
          body: 'Studio is open for you. Tap to start listening.',
          data: { url: '/studio' },
          l10n: expect.objectContaining({
            titleKey: 'push:studioAccessGranted.title',
            bodyKey: 'push:studioAccessGranted.body',
          }),
        }),
      );
    });

    it('pushes a preview request behind Personas, opening the dashboard previews', async () => {
      const { listener, push, notificationPreferences, profilesRepo } = build(
        {},
      );
      await listener.handleNotificationBatchCreated(
        emit(
          makeNotification(
            NotificationType.StudioLandingPreviewRequested,
            requestedPayload,
          ),
          ['member-1'],
        ),
      );

      expect(
        notificationPreferences.recipientsPushEnabled,
      ).toHaveBeenCalledWith(['member-1'], 'personas');
      expect(push.sendSplitByPreviewPreference).toHaveBeenCalledWith(
        ['member-1'],
        expect.objectContaining({
          title: 'A Studio page preview request',
          body: 'Night Shift: our team would like to play Opening on the Studio page',
          data: { url: '/studio/dashboard?persona=persona-1#landing-previews' },
          l10n: {
            titleKey: 'push:studioLandingPreviewRequested.title',
            bodyKey: 'push:studioLandingPreviewRequested.body',
            params: { persona: 'Night Shift', track: 'Opening' },
          },
        }),
      );
      expect(profilesRepo.findOne).not.toHaveBeenCalled();
    });

    it('pushes a live preview behind Personas with the main persona name', async () => {
      const { listener, push, notificationPreferences } = build({});
      await listener.handleNotificationBatchCreated(
        emit(
          makeNotification(
            NotificationType.StudioLandingPreviewLive,
            livePayload,
          ),
          ['member-1'],
        ),
      );

      expect(
        notificationPreferences.recipientsPushEnabled,
      ).toHaveBeenCalledWith(['member-1'], 'personas');
      expect(push.sendSplitByPreviewPreference).toHaveBeenCalledWith(
        ['member-1'],
        expect.objectContaining({
          title: 'Approved for the Studio page',
          body: 'Opening by Night Shift is approved for the Studio page',
          data: { url: '/studio/dashboard?persona=persona-1#landing-previews' },
          l10n: {
            titleKey: 'push:studioLandingPreviewLive.title',
            bodyKey: 'push:studioLandingPreviewLive.body',
            params: { persona: 'Night Shift', track: 'Opening' },
          },
        }),
      );
    });

    it('sends no landing push when Personas is off', async () => {
      const { listener, push } = build({
        pushDisabledCategories: ['personas'],
      });
      await listener.handleNotificationBatchCreated(
        emit(
          makeNotification(
            NotificationType.StudioLandingPreviewRequested,
            requestedPayload,
          ),
        ),
      );
      await listener.handleNotificationBatchCreated(
        emit(
          makeNotification(
            NotificationType.StudioLandingPreviewLive,
            livePayload,
          ),
        ),
      );
      expect(push.sendSplitByPreviewPreference).not.toHaveBeenCalled();
    });

    it('falls back to the dashboard previews without a persona id', async () => {
      const { listener, push } = build({});
      await listener.handleNotificationBatchCreated(
        emit(
          makeNotification(NotificationType.StudioLandingPreviewRequested, {
            ...requestedPayload,
            subprofileId: '',
          }),
        ),
      );
      await listener.handleNotificationBatchCreated(
        emit(
          makeNotification(NotificationType.StudioLandingPreviewLive, {
            ...livePayload,
            subprofileId: '',
          }),
        ),
      );
      const sentCalls = push.sendSplitByPreviewPreference.mock.calls as [
        string[],
        PushPayload,
      ][];
      const urls = sentCalls.map(([, payload]) => payload.data.url);
      expect(urls).toEqual([
        '/studio/dashboard#landing-previews',
        '/studio/dashboard#landing-previews',
      ]);
    });

    it('sends nothing for a landing notice missing its persona name or track title', async () => {
      const { listener, push } = build({});
      for (const missingKey of ['personaName', 'trackTitle']) {
        await listener.handleNotificationBatchCreated(
          emit(
            makeNotification(NotificationType.StudioLandingPreviewRequested, {
              ...requestedPayload,
              [missingKey]: '',
            }),
          ),
        );
      }
      for (const missingKey of ['mainPersonaName', 'trackTitle']) {
        await listener.handleNotificationBatchCreated(
          emit(
            makeNotification(NotificationType.StudioLandingPreviewLive, {
              ...livePayload,
              [missingKey]: '',
            }),
          ),
        );
      }
      expect(push.sendSplitByPreviewPreference).not.toHaveBeenCalled();
    });
  });

  // Studio purchases: a claim for the artist's members, the answer for the buyer.
  describe('Studio purchases', () => {
    const claimedPayload = {
      purchaseId: 'purchase-1',
      subprofileId: 'persona-1',
      artistName: 'Night Shift',
      itemKind: 'release',
      itemTitle: 'Lisbon at four',
      amountCents: 700,
    };
    const answeredPayload = {
      purchaseId: 'purchase-1',
      artistName: 'Night Shift',
      itemKind: 'release',
      itemTitle: 'Lisbon at four',
      amountCents: 700,
      declineReason: 'payment_not_found',
      artistMemberUserId: 'member-2',
    };

    it('pushes a claim to Personas-enabled members, naming the artist and the item and opening the payments page', async () => {
      const { listener, push, notificationPreferences, profilesRepo } = build(
        {},
      );
      await listener.handleNotificationBatchCreated(
        emit(
          makeNotification(
            NotificationType.StudioPurchaseClaimed,
            claimedPayload,
          ),
          ['member-1'],
        ),
      );

      expect(
        notificationPreferences.recipientsPushEnabled,
      ).toHaveBeenCalledWith(['member-1'], 'personas');
      expect(push.sendSplitByPreviewPreference).toHaveBeenCalledWith(
        ['member-1'],
        expect.objectContaining({
          title: 'New payment to confirm',
          body: 'Lisbon at four: a buyer says they paid Night Shift. Confirm it in Studio.',
          data: { url: '/studio/payments?persona=persona-1' },
          l10n: {
            titleKey: 'push:studioPurchaseClaimed.title',
            bodyKey: 'push:studioPurchaseClaimed.body',
            params: { artist: 'Night Shift', item: 'Lisbon at four' },
          },
        }),
      );
      expect(profilesRepo.findOne).not.toHaveBeenCalled();
    });

    it('sends no claim push when Personas is off', async () => {
      const { listener, push } = build({
        pushDisabledCategories: ['personas'],
      });
      await listener.handleNotificationBatchCreated(
        emit(
          makeNotification(
            NotificationType.StudioPurchaseClaimed,
            claimedPayload,
          ),
        ),
      );
      expect(push.sendSplitByPreviewPreference).not.toHaveBeenCalled();
    });

    it.each(['subprofileId', 'artistName', 'itemTitle'])(
      'skips a claim push whose payload misses %s',
      async (missingKey) => {
        const { listener, push } = build({});
        await listener.handleNotificationBatchCreated(
          emit(
            makeNotification(NotificationType.StudioPurchaseClaimed, {
              ...claimedPayload,
              [missingKey]: '',
            }),
          ),
        );
        expect(push.sendSplitByPreviewPreference).not.toHaveBeenCalled();
      },
    );

    it('pushes a confirmation and a decline to the buyer with no category gate, opening the purchases page', async () => {
      const { listener, push, notificationPreferences } = build({
        pushDisabledCategories: ['personas'],
      });
      await listener.handleNotificationBatchCreated(
        emit(
          makeNotification(
            NotificationType.StudioPurchaseConfirmed,
            answeredPayload,
          ),
          ['buyer-1'],
        ),
      );
      await listener.handleNotificationBatchCreated(
        emit(
          makeNotification(
            NotificationType.StudioPurchaseDeclined,
            answeredPayload,
          ),
          ['buyer-1'],
        ),
      );

      expect(
        notificationPreferences.recipientsPushEnabled,
      ).not.toHaveBeenCalled();
      expect(push.sendSplitByPreviewPreference).toHaveBeenNthCalledWith(
        1,
        ['buyer-1'],
        expect.objectContaining({
          title: 'Payment confirmed',
          body: 'Night Shift confirmed your payment for Lisbon at four. Your download is ready.',
          data: { url: '/account/music-purchases' },
          l10n: {
            titleKey: 'push:studioPurchaseConfirmed.title',
            bodyKey: 'push:studioPurchaseConfirmed.body',
            params: { artist: 'Night Shift', item: 'Lisbon at four' },
          },
        }),
      );
      expect(push.sendSplitByPreviewPreference).toHaveBeenNthCalledWith(
        2,
        ['buyer-1'],
        expect.objectContaining({
          title: 'Payment not confirmed',
          body: 'Night Shift could not confirm your payment for Lisbon at four. Open Studio to see why.',
          data: { url: '/account/music-purchases' },
          l10n: {
            titleKey: 'push:studioPurchaseDeclined.title',
            bodyKey: 'push:studioPurchaseDeclined.body',
            params: { artist: 'Night Shift', item: 'Lisbon at four' },
          },
        }),
      );
    });

    it('keeps the amount, the decline reason and every member out of the push', async () => {
      const { listener, push } = build({});
      for (const type of [
        NotificationType.StudioPurchaseClaimed,
        NotificationType.StudioPurchaseConfirmed,
        NotificationType.StudioPurchaseDeclined,
      ]) {
        await listener.handleNotificationBatchCreated(
          emit(
            makeNotification(type, { ...claimedPayload, ...answeredPayload }),
            ['recipient-1'],
          ),
        );
      }

      const sent = JSON.stringify(push.sendSplitByPreviewPreference.mock.calls);
      expect(push.sendSplitByPreviewPreference).toHaveBeenCalledTimes(3);
      expect(sent).not.toContain('700');
      expect(sent).not.toContain('payment_not_found');
      expect(sent).not.toContain('member-');
    });

    it('sends no push for an expired claim', async () => {
      const { listener, push } = build({});
      await listener.handleNotificationBatchCreated(
        emit(
          makeNotification(
            NotificationType.StudioPurchaseExpired,
            answeredPayload,
          ),
        ),
      );
      expect(push.sendToUsers).not.toHaveBeenCalled();
      expect(push.sendSplitByPreviewPreference).not.toHaveBeenCalled();
    });
  });

  // Studio v3: an update from a persona the member follows.
  describe('PersonaPost', () => {
    const postPayload = {
      subprofileName: 'Night Shift',
      subprofileSlugOrHandle: 'night-shift',
      subprofileId: 'persona-1',
      postId: 'post-1',
      excerpt: 'New single out Friday',
    };

    it('pushes behind the Personas you follow switch, titled with the persona and opening its updates', async () => {
      const { listener, push, notificationPreferences, profilesRepo } = build(
        {},
      );
      await listener.handleNotificationBatchCreated(
        emit(makeNotification(NotificationType.PersonaPost, postPayload)),
      );

      expect(
        notificationPreferences.recipientsPushEnabled,
      ).toHaveBeenCalledWith(['recipient-1'], 'persona_follows');
      const [userIds, payload] = push.sendToUsers.mock.calls[0] as [
        string[],
        PushPayload,
      ];
      expect(userIds).toEqual(['recipient-1']);
      expect(payload.title).toBe('Night Shift');
      expect(payload.body).toBe('New single out Friday');
      expect(payload.data.url).toBe('/p/night-shift#updates');
      expect(payload.l10n).toEqual({
        titleKey: 'push:personaPost.title',
        bodyKey: 'push:personaPost.body',
        params: { persona: 'Night Shift', excerpt: 'New single out Friday' },
      });
      // The persona owner is never looked up, so no face rides along.
      expect(payload.icon).toBeUndefined();
      expect(profilesRepo.findOne).not.toHaveBeenCalled();
    });

    it('sends nothing when Personas you follow is off', async () => {
      const { listener, push } = build({
        pushDisabledCategories: ['persona_follows'],
      });
      await listener.handleNotificationBatchCreated(
        emit(makeNotification(NotificationType.PersonaPost, postPayload)),
      );
      expect(push.sendToUsers).not.toHaveBeenCalled();
    });

    it.each([
      ['the persona name', { subprofileName: '' }],
      ['the excerpt', { excerpt: '' }],
      ['the persona address', { subprofileSlugOrHandle: '' }],
    ])('sends no push when %s is empty', async (_label, overrides) => {
      const { listener, push } = build({});
      await listener.handleNotificationBatchCreated(
        emit(
          makeNotification(NotificationType.PersonaPost, {
            ...postPayload,
            ...overrides,
          }),
        ),
      );
      expect(push.sendToUsers).not.toHaveBeenCalled();
    });

    it('keeps a film slug and a preview token out of the excerpt (SEC-119, SEC-121)', async () => {
      const { listener, push } = build({});
      await listener.handleNotificationBatchCreated(
        emit(
          makeNotification(NotificationType.PersonaPost, {
            ...postPayload,
            excerpt:
              'premiere https://queerpulse.com/cinema/films/night-swim and /studio/preview/s3cretT0ken tonight',
          }),
        ),
      );
      const [, payload] = push.sendToUsers.mock.calls[0] as [
        string[],
        PushPayload,
      ];
      expect(payload.body).toBe('premiere and tonight');
      expect(JSON.stringify(payload)).not.toMatch(/night-swim|s3cretT0ken/);
    });

    it('sends no push when the excerpt was only a film link cut at the tail', async () => {
      const { listener, push } = build({});
      await listener.handleNotificationBatchCreated(
        emit(
          makeNotification(NotificationType.PersonaPost, {
            ...postPayload,
            excerpt: 'https://queerpulse.com/cinema/films/a-very-long-ti…',
          }),
        ),
      );
      expect(push.sendToUsers).not.toHaveBeenCalled();
    });

    it('escapes the persona address in the link', async () => {
      const { listener, push } = build({});
      await listener.handleNotificationBatchCreated(
        emit(
          makeNotification(NotificationType.PersonaPost, {
            ...postPayload,
            subprofileSlugOrHandle: 'night shift',
          }),
        ),
      );
      const [, payload] = push.sendToUsers.mock.calls[0] as [
        string[],
        PushPayload,
      ];
      expect(payload.data.url).toBe('/p/night%20shift#updates');
    });
  });

  // Studio artist kinds: a new episode of a show the member follows.
  describe('StudioEpisodePublished', () => {
    const episodePayload = {
      subprofileName: 'Lisbon After Dark',
      subprofileSlugOrHandle: 'lisbon-after-dark',
      subprofileId: 'persona-1',
      releaseId: 'show-1',
      trackId: 'episode-1',
      releaseTitle: 'Lisbon After Dark',
      trackTitle: 'Housing in Lisbon',
    };

    it('pushes behind the Personas you follow switch, naming the show and the episode and opening the episode page', async () => {
      const { listener, push, notificationPreferences, profilesRepo } = build(
        {},
      );
      await listener.handleNotificationBatchCreated(
        emit(
          makeNotification(
            NotificationType.StudioEpisodePublished,
            episodePayload,
          ),
        ),
      );

      expect(
        notificationPreferences.recipientsPushEnabled,
      ).toHaveBeenCalledWith(['recipient-1'], 'persona_follows');
      const [userIds, payload] = push.sendToUsers.mock.calls[0] as [
        string[],
        PushPayload,
      ];
      expect(userIds).toEqual(['recipient-1']);
      expect(payload.title).toBe('New episode of Lisbon After Dark');
      expect(payload.body).toBe('Lisbon After Dark: Housing in Lisbon');
      expect(payload.data.url).toBe('/studio/track?id=episode-1');
      expect(payload.l10n).toEqual({
        titleKey: 'push:studioEpisodePublished.title',
        bodyKey: 'push:studioEpisodePublished.body',
        params: {
          persona: 'Lisbon After Dark',
          show: 'Lisbon After Dark',
          episode: 'Housing in Lisbon',
        },
      });
      expect(payload.icon).toBeUndefined();
      expect(profilesRepo.findOne).not.toHaveBeenCalled();
    });

    it('sends nothing when Personas you follow is off', async () => {
      const { listener, push } = build({
        pushDisabledCategories: ['persona_follows'],
      });
      await listener.handleNotificationBatchCreated(
        emit(
          makeNotification(
            NotificationType.StudioEpisodePublished,
            episodePayload,
          ),
        ),
      );
      expect(push.sendToUsers).not.toHaveBeenCalled();
    });

    it.each([
      ['the persona name', { subprofileName: '' }],
      ['the show title', { releaseTitle: '' }],
      ['the episode title', { trackTitle: '' }],
      ['the persona address', { subprofileSlugOrHandle: '' }],
      ['the episode id', { trackId: '' }],
    ])('sends no push when %s is empty', async (_label, overrides) => {
      const { listener, push } = build({});
      await listener.handleNotificationBatchCreated(
        emit(
          makeNotification(NotificationType.StudioEpisodePublished, {
            ...episodePayload,
            ...overrides,
          }),
        ),
      );
      expect(push.sendToUsers).not.toHaveBeenCalled();
    });

    it('escapes the episode id in the link', async () => {
      const { listener, push } = build({});
      await listener.handleNotificationBatchCreated(
        emit(
          makeNotification(NotificationType.StudioEpisodePublished, {
            ...episodePayload,
            trackId: 'episode 1',
          }),
        ),
      );
      const [, payload] = push.sendToUsers.mock.calls[0] as [
        string[],
        PushPayload,
      ];
      expect(payload.data.url).toBe('/studio/track?id=episode%201');
    });
  });

  // Collaborative playlists: an invitation pushes behind Invitations and a
  // pick behind Personas; the answers stay in the bell.
  describe('Studio playlist editors', () => {
    const invitePayload = {
      playlistId: 'playlist 1',
      playlistName: 'Night bus',
      actorId: 'actor-1',
    };

    it('pushes an invitation behind the Invitations switch, naming the owner and the playlist', async () => {
      const { listener, push, notificationPreferences } = build({
        actorProfile: ACTOR,
      });
      await listener.handleNotificationBatchCreated(
        emit(
          makeNotification(
            NotificationType.StudioPlaylistEditorInvite,
            invitePayload,
          ),
        ),
      );

      expect(
        notificationPreferences.recipientsPushEnabled,
      ).toHaveBeenCalledWith(['recipient-1'], 'invitations');
      expect(push.sendSplitByPreviewPreference).toHaveBeenCalledWith(
        ['recipient-1'],
        expect.anything(),
        GENERIC_PUSH_COPY.notification,
      );
      const [, payload] = push.sendToUsers.mock.calls[0] as [
        string[],
        PushPayload,
      ];
      expect(payload.title).toBe('Playlist invite');
      expect(payload.body).toBe('Ana Silva invited you to edit Night bus');
      expect(payload.data.url).toBe('/studio/collection?id=playlist%201');
      expect(payload.l10n).toEqual({
        titleKey: 'push:studioPlaylistEditorInvite.title',
        bodyKey: 'push:studioPlaylistEditorInvite.body',
        params: { name: 'Ana Silva', playlist: 'Night bus' },
      });
    });

    it('pushes a pick behind the Personas switch, naming the persona', async () => {
      const { listener, push, notificationPreferences } = build({
        actorProfile: ACTOR,
      });
      await listener.handleNotificationBatchCreated(
        emit(
          makeNotification(NotificationType.StudioPlaylistEditorAdded, {
            ...invitePayload,
            personaName: 'Night Shift',
          }),
        ),
      );

      expect(
        notificationPreferences.recipientsPushEnabled,
      ).toHaveBeenCalledWith(['recipient-1'], 'personas');
      const [, payload] = push.sendToUsers.mock.calls[0] as [
        string[],
        PushPayload,
      ];
      expect(payload.title).toBe('You can edit a playlist');
      expect(payload.body).toBe(
        'Ana Silva added you as an editor of Night bus (Night Shift)',
      );
      expect(payload.l10n).toEqual({
        titleKey: 'push:studioPlaylistEditorAdded.title',
        bodyKey: 'push:studioPlaylistEditorAdded.body',
        params: {
          name: 'Ana Silva',
          playlist: 'Night bus',
          persona: 'Night Shift',
        },
      });
    });

    it('sends nothing when Invitations is off', async () => {
      const { listener, push } = build({
        actorProfile: ACTOR,
        pushDisabledCategories: ['invitations'],
      });
      await listener.handleNotificationBatchCreated(
        emit(
          makeNotification(
            NotificationType.StudioPlaylistEditorInvite,
            invitePayload,
          ),
        ),
      );
      expect(push.sendToUsers).not.toHaveBeenCalled();
    });

    it.each(['playlistId', 'playlistName'])(
      'sends no invitation push when %s is missing',
      async (missingKey) => {
        const { listener, push } = build({ actorProfile: ACTOR });
        await listener.handleNotificationBatchCreated(
          emit(
            makeNotification(NotificationType.StudioPlaylistEditorInvite, {
              ...invitePayload,
              [missingKey]: '',
            }),
          ),
        );
        expect(push.sendToUsers).not.toHaveBeenCalled();
      },
    );

    it('sends no pick push when the persona name is missing', async () => {
      const { listener, push } = build({ actorProfile: ACTOR });
      await listener.handleNotificationBatchCreated(
        emit(
          makeNotification(
            NotificationType.StudioPlaylistEditorAdded,
            invitePayload,
          ),
        ),
      );
      expect(push.sendToUsers).not.toHaveBeenCalled();
    });

    it.each([
      NotificationType.StudioPlaylistEditorInviteAccepted,
      NotificationType.StudioPlaylistEditorInviteDeclined,
    ])('keeps %s in the bell with no push', async (type) => {
      const { listener, push } = build({ actorProfile: ACTOR });
      await listener.handleNotificationBatchCreated(
        emit(makeNotification(type, invitePayload)),
      );
      expect(push.sendToUsers).not.toHaveBeenCalled();
    });
  });

  describe('Listing team', () => {
    const invitePayload = {
      subprofileId: 'persona-1',
      personaName: 'River Ink',
      listingName: 'Ink House',
      listingSlug: 'ink-house',
      roleLabel: 'Tattoo artist',
    };
    const requestPayload = {
      listingRef: 'QPL-2026-0042',
      listingName: 'Ink House',
      personaName: 'River Ink',
      personaHandle: 'river-ink',
    };
    const acceptedByListingPayload = {
      initiatedBy: 'listing',
      listingName: 'Ink House',
      listingSlug: 'ink-house',
      personaName: 'River Ink',
      personaHandle: 'river-ink',
      listingRef: 'QPL-2026-0042',
    };
    const acceptedByPersonaPayload = {
      initiatedBy: 'persona',
      listingName: 'Ink House',
      listingSlug: 'ink-house',
      personaName: 'River Ink',
      personaHandle: 'river-ink',
      subprofileId: 'persona-1',
    };

    it("pushes an invite behind Personas and opens the persona's Works at pane", async () => {
      const { listener, push, notificationPreferences } = build({});
      await listener.handleNotificationBatchCreated(
        emit(
          makeNotification(NotificationType.ListingTeamInvite, invitePayload),
        ),
      );

      expect(
        notificationPreferences.recipientsPushEnabled,
      ).toHaveBeenCalledWith(['recipient-1'], 'personas');
      const [, payload] = push.sendToUsers.mock.calls[0] as [
        string[],
        PushPayload,
      ];
      expect(payload.title).toBe('Team invite');
      expect(payload.body).toBe('Ink House invited River Ink to join the team');
      expect(payload.data.url).toBe(
        '/account/subprofiles/persona-1/edit?pane=works-at',
      );
      expect(payload.l10n).toEqual({
        titleKey: 'push:listingTeamInvite.title',
        bodyKey: 'push:listingTeamInvite.body',
        params: { persona: 'River Ink', listing: 'Ink House' },
      });
      expect(payload.icon).toBeUndefined();
    });

    it('pushes a request behind Listings and opens the Team section', async () => {
      const { listener, push, notificationPreferences } = build({});
      await listener.handleNotificationBatchCreated(
        emit(
          makeNotification(NotificationType.ListingTeamRequest, requestPayload),
        ),
      );

      expect(
        notificationPreferences.recipientsPushEnabled,
      ).toHaveBeenCalledWith(['recipient-1'], 'listings');
      const [, payload] = push.sendToUsers.mock.calls[0] as [
        string[],
        PushPayload,
      ];
      expect(payload.title).toBe('Team request');
      expect(payload.body).toBe(
        'River Ink asked to join the team at Ink House',
      );
      expect(payload.data.url).toBe(
        '/local/directory/list/QPL-2026-0042/edit#lb-editor-team',
      );
      expect(payload.l10n).toEqual({
        titleKey: 'push:listingTeamRequest.title',
        bodyKey: 'push:listingTeamRequest.body',
        params: { persona: 'River Ink', listing: 'Ink House' },
      });
    });

    it("opens the starting side's own surface on an acceptance", async () => {
      const listingStarted = build({});
      await listingStarted.listener.handleNotificationBatchCreated(
        emit(
          makeNotification(
            NotificationType.ListingTeamAccepted,
            acceptedByListingPayload,
          ),
        ),
      );
      const [, listingPayload] = listingStarted.push.sendToUsers.mock
        .calls[0] as [string[], PushPayload];
      expect(listingPayload.title).toBe('Team link confirmed');
      expect(listingPayload.body).toBe(
        'River Ink is now on the team at Ink House',
      );
      expect(listingPayload.data.url).toBe(
        '/local/directory/list/QPL-2026-0042/edit#lb-editor-team',
      );

      const personaStarted = build({});
      await personaStarted.listener.handleNotificationBatchCreated(
        emit(
          makeNotification(
            NotificationType.ListingTeamAccepted,
            acceptedByPersonaPayload,
          ),
        ),
      );
      const [, personaPayload] = personaStarted.push.sendToUsers.mock
        .calls[0] as [string[], PushPayload];
      expect(personaPayload.data.url).toBe(
        '/account/subprofiles/persona-1/edit?pane=works-at',
      );
      expect(personaPayload.l10n).toEqual({
        titleKey: 'push:listingTeamAccepted.title',
        bodyKey: 'push:listingTeamAccepted.body',
        params: { persona: 'River Ink', listing: 'Ink House' },
      });
    });

    it('sends nothing for a team payload missing a name or its link id', async () => {
      const cases: Array<[NotificationType, Record<string, unknown>]> = [
        [NotificationType.ListingTeamInvite, invitePayload],
        [NotificationType.ListingTeamRequest, requestPayload],
        [NotificationType.ListingTeamAccepted, acceptedByListingPayload],
        [NotificationType.ListingTeamAccepted, acceptedByPersonaPayload],
      ];
      const requiredKeys = [
        'personaName',
        'listingName',
        'subprofileId',
        'listingRef',
      ];
      for (const [type, payload] of cases) {
        for (const missingKey of requiredKeys) {
          if (!(missingKey in payload)) continue;
          const { listener, push } = build({});
          await listener.handleNotificationBatchCreated(
            emit(makeNotification(type, { ...payload, [missingKey]: '' })),
          );
          expect(push.sendToUsers).not.toHaveBeenCalled();
        }
      }
    });

    it('sends nothing when the category is off', async () => {
      const invite = build({ pushDisabledCategories: ['personas'] });
      await invite.listener.handleNotificationBatchCreated(
        emit(
          makeNotification(NotificationType.ListingTeamInvite, invitePayload),
        ),
      );
      expect(invite.push.sendToUsers).not.toHaveBeenCalled();

      const listings = build({ pushDisabledCategories: ['listings'] });
      await listings.listener.handleNotificationBatchCreated(
        emit(
          makeNotification(NotificationType.ListingTeamRequest, requestPayload),
        ),
      );
      await listings.listener.handleNotificationBatchCreated(
        emit(
          makeNotification(
            NotificationType.ListingTeamAccepted,
            acceptedByListingPayload,
          ),
        ),
      );
      expect(listings.push.sendToUsers).not.toHaveBeenCalled();
    });
  });

  describe('Listing team members', () => {
    const memberInvitePayload = {
      listingName: 'Ink House',
      listingSlug: 'ink-house',
      roleLabel: 'Tattoo artist',
    };
    const memberAcceptedPayload = {
      listingRef: 'QPL-2026-0042',
      listingName: 'Ink House',
      listingSlug: 'ink-house',
      memberName: 'Ana Silva',
      memberSlug: 'ana-silva',
    };

    it("pushes an invite behind Listings and opens the member's Places section", async () => {
      const { listener, push, notificationPreferences } = build({});
      await listener.handleNotificationBatchCreated(
        emit(
          makeNotification(
            NotificationType.ListingTeamMemberInvite,
            memberInvitePayload,
          ),
        ),
      );

      expect(
        notificationPreferences.recipientsPushEnabled,
      ).toHaveBeenCalledWith(['recipient-1'], 'listings');
      const [, payload] = push.sendToUsers.mock.calls[0] as [
        string[],
        PushPayload,
      ];
      expect(payload.title).toBe('Team invite');
      expect(payload.body).toBe('Ink House invited you to join the team');
      expect(payload.data.url).toBe('/account/profile#places');
      expect(payload.l10n).toEqual({
        titleKey: 'push:listingTeamMemberInvite.title',
        bodyKey: 'push:listingTeamMemberInvite.body',
        params: { listing: 'Ink House' },
      });
    });

    it('pushes an acceptance behind Listings and opens the Team section', async () => {
      const { listener, push, notificationPreferences } = build({});
      await listener.handleNotificationBatchCreated(
        emit(
          makeNotification(
            NotificationType.ListingTeamMemberAccepted,
            memberAcceptedPayload,
          ),
        ),
      );

      expect(
        notificationPreferences.recipientsPushEnabled,
      ).toHaveBeenCalledWith(['recipient-1'], 'listings');
      const [, payload] = push.sendToUsers.mock.calls[0] as [
        string[],
        PushPayload,
      ];
      expect(payload.title).toBe('Team invite accepted');
      expect(payload.body).toBe(
        'Ana Silva accepted the team invite for Ink House',
      );
      expect(payload.data.url).toBe(
        '/local/directory/list/QPL-2026-0042/edit#lb-editor-team',
      );
      expect(payload.l10n).toEqual({
        titleKey: 'push:listingTeamMemberAccepted.title',
        bodyKey: 'push:listingTeamMemberAccepted.body',
        params: { member: 'Ana Silva', listing: 'Ink House' },
      });
    });

    it('sends nothing for a member team payload missing a name or its listing ref', async () => {
      const cases: Array<[NotificationType, Record<string, unknown>]> = [
        [NotificationType.ListingTeamMemberInvite, memberInvitePayload],
        [NotificationType.ListingTeamMemberAccepted, memberAcceptedPayload],
      ];
      const requiredKeys = ['listingName', 'memberName', 'listingRef'];
      for (const [type, payload] of cases) {
        for (const missingKey of requiredKeys) {
          if (!(missingKey in payload)) continue;
          const { listener, push } = build({});
          await listener.handleNotificationBatchCreated(
            emit(makeNotification(type, { ...payload, [missingKey]: '' })),
          );
          expect(push.sendToUsers).not.toHaveBeenCalled();
        }
      }
    });

    it('sends nothing when Listings is off', async () => {
      const { listener, push } = build({
        pushDisabledCategories: ['listings'],
      });
      await listener.handleNotificationBatchCreated(
        emit(
          makeNotification(
            NotificationType.ListingTeamMemberInvite,
            memberInvitePayload,
          ),
        ),
      );
      await listener.handleNotificationBatchCreated(
        emit(
          makeNotification(
            NotificationType.ListingTeamMemberAccepted,
            memberAcceptedPayload,
          ),
        ),
      );
      expect(push.sendToUsers).not.toHaveBeenCalled();
    });
  });
});
