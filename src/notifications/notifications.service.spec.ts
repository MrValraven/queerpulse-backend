import { NotFoundException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { FindOperator } from 'typeorm';
import { BlockFilterService } from '../social/block-filter.service';
import { CommunityMember } from '../communities/entities/community-member.entity';
import { CommunityKindLookupService } from '../communities/community-kind-lookup.service';
import {
  resetImageUrlBaseForTesting,
  setImageUrlBase,
  toImageUrlByReference,
} from '../common/image-url';
import { Event } from '../events/entities/event.entity';
import { eventCoverPhotoReference } from '../storage/public-media-reference';
import {
  Community,
  CommunityKind,
} from '../communities/entities/community.entity';
import { Mute } from '../social/entities/mute.entity';
import { Profile } from '../users/entities/profile.entity';
import { User } from '../users/entities/user.entity';
import { Notification, NotificationType } from './entities/notification.entity';
import { visibleThroughMailboxSeatRules } from './notification-mailbox-block';
import { visibleThroughActorBlocks } from './notification-actor-block';
import { NotificationPreferencesService } from './notification-preferences.service';
import {
  NOTIFICATION_BATCH_CREATED,
  NOTIFICATION_CREATED,
  NOTIFICATION_STATE_CHANGED,
} from './notification.events';
import { NotificationsService } from './notifications.service';

describe('NotificationsService', () => {
  let service: NotificationsService;
  let emit: jest.Mock;
  let blockFilter: {
    isBlockedEitherWay: jest.Mock;
    isMutedBy: jest.Mock;
    blockedUserIds: jest.Mock;
  };
  let repo: {
    create: jest.Mock;
    save: jest.Mock;
    find: jest.Mock;
    findOne: jest.Mock;
    update: jest.Mock;
    delete: jest.Mock;
    count: jest.Mock;
  };
  let profileRepo: { find: jest.Mock };
  let muteRepo: { find: jest.Mock };
  let userRepo: { find: jest.Mock };
  let communityRepo: { findOne: jest.Mock };
  let communityMemberRepo: { find: jest.Mock };
  let communityKinds: { kindsForSlugs: jest.Mock };
  let eventRepo: { find: jest.Mock };
  let notificationPreferences: {
    isInAppEnabled: jest.Mock;
    recipientsInAppEnabled: jest.Mock;
  };

  beforeEach(async () => {
    repo = {
      create: jest.fn((value: unknown) => value),
      save: jest.fn((value: unknown) => value),
      find: jest.fn().mockResolvedValue([]),
      // The single-create bundle lookup: no unread row to absorb into, so a
      // bundleable type writes a fresh row.
      findOne: jest.fn().mockResolvedValue(null),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      delete: jest.fn().mockResolvedValue({ affected: 1 }),
      count: jest.fn().mockResolvedValue(0),
    };
    profileRepo = { find: jest.fn().mockResolvedValue([]) };
    muteRepo = { find: jest.fn().mockResolvedValue([]) };
    // Only consulted on the fan-out's dangling-recipient recovery path, so the
    // default is "never asked".
    userRepo = { find: jest.fn().mockResolvedValue([]) };
    // Community volume gating short-circuits for every type outside
    // COMMUNITY_LEVELS_WANTING, so these exist for injection more than for
    // behaviour.
    communityRepo = { findOne: jest.fn().mockResolvedValue(null) };
    communityMemberRepo = { find: jest.fn().mockResolvedValue([]) };
    // Default: no slug resolves to a kind, so no row gains a communityKind.
    communityKinds = {
      kindsForSlugs: jest
        .fn()
        .mockResolvedValue(new Map<string, CommunityKind>()),
    };
    // Default: no event resolves, so no reminder row gains an eventCoverUrl.
    eventRepo = { find: jest.fn().mockResolvedValue([]) };
    emit = jest.fn();
    blockFilter = {
      isBlockedEitherWay: jest.fn().mockResolvedValue(false),
      isMutedBy: jest.fn().mockResolvedValue(false),
      // Batched, either-way block lookup used by the fan-out path.
      blockedUserIds: jest.fn().mockResolvedValue(new Set<string>()),
    };
    // Default: every category is on (no stored override) — the single-create
    // gate lets everything through, and the fan-out gate echoes its input back.
    notificationPreferences = {
      isInAppEnabled: jest.fn().mockResolvedValue(true),
      recipientsInAppEnabled: jest
        .fn()
        .mockImplementation((userIds: string[]) => Promise.resolve(userIds)),
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        NotificationsService,
        { provide: getRepositoryToken(Notification), useValue: repo },
        { provide: getRepositoryToken(Profile), useValue: profileRepo },
        { provide: getRepositoryToken(Mute), useValue: muteRepo },
        { provide: getRepositoryToken(User), useValue: userRepo },
        { provide: getRepositoryToken(Community), useValue: communityRepo },
        {
          provide: getRepositoryToken(CommunityMember),
          useValue: communityMemberRepo,
        },
        { provide: EventEmitter2, useValue: { emit } },
        { provide: BlockFilterService, useValue: blockFilter },
        {
          provide: NotificationPreferencesService,
          useValue: notificationPreferences,
        },
        { provide: CommunityKindLookupService, useValue: communityKinds },
        { provide: getRepositoryToken(Event), useValue: eventRepo },
      ],
    }).compile();
    service = module.get(NotificationsService);
  });

  describe('NOTIFICATION_CREATED announcements', () => {
    it('announces the persisted row so the gateway can push it', async () => {
      repo.save.mockResolvedValue({
        id: 'n1',
        userId: 'u1',
        type: NotificationType.VouchReceived,
        payload: { voucherId: 'u2' },
        read: false,
      });
      await service.create('u1', NotificationType.VouchReceived, {
        voucherId: 'u2',
      });
      expect(emit).toHaveBeenCalledWith(NOTIFICATION_CREATED, {
        userId: 'u1',
        notification: expect.objectContaining({
          id: 'n1',
          userId: 'u1',
        }) as unknown,
      });
    });

    it('also fires ONE NOTIFICATION_BATCH_CREATED per write, for the push listener', async () => {
      repo.save.mockResolvedValue({
        id: 'n1',
        userId: 'u1',
        type: NotificationType.VouchReceived,
        payload: { voucherId: 'u2' },
        read: false,
      });
      await service.create(
        'u1',
        NotificationType.VouchReceived,
        { voucherId: 'u2' },
        'u2',
      );
      expect(emit).toHaveBeenCalledWith(NOTIFICATION_BATCH_CREATED, {
        userIds: ['u1'],
        type: NotificationType.VouchReceived,
        payload: { voucherId: 'u2' },
        actorId: 'u2',
        notification: expect.objectContaining({ id: 'n1' }) as unknown,
      });
    });

    it('announces only after the write, never before', async () => {
      const order: string[] = [];
      repo.save.mockImplementation(() => {
        order.push('save');
        return Promise.resolve({ id: 'n1', userId: 'u1' });
      });
      emit.mockImplementation(() => order.push('emit'));
      await service.create('u1', NotificationType.PromotedToMember);
      // One NOTIFICATION_CREATED (socket) + one NOTIFICATION_BATCH_CREATED
      // (push) — both only after the save.
      expect(order).toEqual(['save', 'emit', 'emit']);
    });

    it('announces once per recipient with that recipient as the target', async () => {
      repo.save.mockResolvedValue([
        { id: 'n1', userId: 'u1' },
        { id: 'n2', userId: 'u2' },
      ]);
      await service.createForRecipients(
        ['u1', 'u2'],
        NotificationType.NewMessage,
        { conversationId: 'c1' },
      );
      expect(emit).toHaveBeenCalledWith(NOTIFICATION_CREATED, {
        userId: 'u1',
        notification: expect.objectContaining({ id: 'n1' }) as unknown,
      });
      expect(emit).toHaveBeenCalledWith(NOTIFICATION_CREATED, {
        userId: 'u2',
        notification: expect.objectContaining({ id: 'n2' }) as unknown,
      });
    });

    it('fires exactly ONE NOTIFICATION_BATCH_CREATED for a whole fan-out, carrying every recipient — the fix for the push N+1', async () => {
      repo.save.mockResolvedValue([
        { id: 'n1', userId: 'u1' },
        { id: 'n2', userId: 'u2' },
        { id: 'n3', userId: 'u3' },
      ]);
      await service.createForRecipients(
        ['u1', 'u2', 'u3'],
        NotificationType.EventUpdated,
        { title: 'Trivia Night', eventSlug: 'trivia-night' },
        'organizer-1',
      );
      // 3 per-row NOTIFICATION_CREATED (socket) + exactly 1
      // NOTIFICATION_BATCH_CREATED (push) — not 3.
      expect(emit).toHaveBeenCalledTimes(4);
      const batchCalls = emit.mock.calls.filter(
        (call: [string, unknown]) => call[0] === NOTIFICATION_BATCH_CREATED,
      ) as [string, unknown][];
      expect(batchCalls).toHaveLength(1);
      const [, batchEventPayload] = batchCalls[0] as [string, unknown];
      expect(batchEventPayload).toEqual({
        userIds: ['u1', 'u2', 'u3'],
        type: NotificationType.EventUpdated,
        payload: { title: 'Trivia Night', eventSlug: 'trivia-night' },
        actorId: 'organizer-1',
        notification: expect.objectContaining({ id: 'n1' }) as unknown,
      });
    });
  });

  // `save([...])` is one multi-row statement in one transaction, so before the
  // recovery path below a single recipient id that no longer named a user took
  // the whole fan-out down with it: every other matching member silently lost
  // their notification, on every new listing, until someone hand-deleted the
  // dangling row.
  describe('dangling recipient recovery', () => {
    const foreignKeyViolation = Object.assign(new Error('insert failed'), {
      code: '23503',
      constraint: 'FK_notifications_user_id',
    });

    it('keeps the rest of the batch when one recipient no longer names a user', async () => {
      repo.save
        .mockRejectedValueOnce(foreignKeyViolation)
        .mockResolvedValueOnce([
          { id: 'n1', userId: 'u1' },
          { id: 'n3', userId: 'u3' },
        ]);
      // `u2` was erased; its saved-search row outlived it.
      userRepo.find.mockResolvedValue([{ id: 'u1' }, { id: 'u3' }]);

      const saved = await service.createForRecipients(
        ['u1', 'u2', 'u3'],
        NotificationType.HousingListingMatch,
        { slug: 'sunny-room' },
      );

      expect(saved).toEqual(['u1', 'u3']);
      // The retry carries only the recipients that still exist.
      const saveCalls = repo.save.mock.calls as [{ userId: string }[]][];
      const [retriedRows] = saveCalls[1] ?? [[]];
      expect((retriedRows ?? []).map((row) => row.userId)).toEqual([
        'u1',
        'u3',
      ]);
    });

    it('announces only the recipients that actually hold a row', async () => {
      repo.save
        .mockRejectedValueOnce(foreignKeyViolation)
        .mockResolvedValueOnce([{ id: 'n1', userId: 'u1' }]);
      userRepo.find.mockResolvedValue([{ id: 'u1' }]);

      await service.createForRecipients(
        ['u1', 'u2'],
        NotificationType.HousingListingMatch,
        { slug: 'sunny-room' },
      );

      const batchCalls = emit.mock.calls.filter(
        (call: [string, unknown]) => call[0] === NOTIFICATION_BATCH_CREATED,
      ) as [string, { userIds: string[] }][];
      expect(batchCalls).toHaveLength(1);
      const [, batchEventPayload] = batchCalls[0] ?? ['', { userIds: [] }];
      expect(batchEventPayload.userIds).toEqual(['u1']);
    });

    it('writes nothing and announces nothing when every recipient is dangling', async () => {
      repo.save.mockRejectedValueOnce(foreignKeyViolation);
      userRepo.find.mockResolvedValue([]);

      const saved = await service.createForRecipients(
        ['u1'],
        NotificationType.HousingListingMatch,
        { slug: 'sunny-room' },
      );

      expect(saved).toEqual([]);
      expect(repo.save).toHaveBeenCalledTimes(1);
      expect(emit).not.toHaveBeenCalled();
    });

    it('rethrows anything that is not a violation of the recipient foreign key', async () => {
      const deadlock = Object.assign(new Error('deadlock detected'), {
        code: '40P01',
      });
      repo.save.mockRejectedValueOnce(deadlock);

      await expect(
        service.createForRecipients(
          ['u1', 'u2'],
          NotificationType.HousingListingMatch,
          { slug: 'sunny-room' },
        ),
      ).rejects.toBe(deadlock);
      // No speculative retry, and no pointless existence lookup.
      expect(userRepo.find).not.toHaveBeenCalled();
      expect(repo.save).toHaveBeenCalledTimes(1);
    });
  });

  // Block/mute enforcement is at WRITE time: suppressing the row also
  // suppresses the `NOTIFICATION_CREATED` push, which a read-time filter in
  // `list()` could never have taken back. See `NotificationsService.create`.
  describe('block/mute suppression', () => {
    it('writes nothing and pushes nothing when the actor is blocked either way', async () => {
      blockFilter.isBlockedEitherWay.mockResolvedValue(true);

      const result = await service.create(
        'u1',
        NotificationType.VouchReceived,
        { voucherId: 'u2' },
        'u2',
      );

      expect(result).toBeNull();
      expect(repo.save).not.toHaveBeenCalled();
      expect(emit).not.toHaveBeenCalled();
    });

    it('skips the gate for a masked actor, so a block cannot reveal who wrote an anonymous thread', async () => {
      blockFilter.isBlockedEitherWay.mockResolvedValue(true);
      blockFilter.isMutedBy.mockResolvedValue(true);

      const result = await service.create(
        'u1',
        NotificationType.ForumThreadReply,
        { source: 'forum', threadSlug: 'hello', isActorMasked: true },
        'u2',
      );

      expect(result).not.toBeNull();
      expect(repo.save).toHaveBeenCalledTimes(1);
      expect(blockFilter.isBlockedEitherWay).not.toHaveBeenCalled();
      expect(blockFilter.isMutedBy).not.toHaveBeenCalled();
    });

    it('writes nothing when the recipient has muted the actor', async () => {
      blockFilter.isMutedBy.mockResolvedValue(true);

      const result = await service.create(
        'u1',
        NotificationType.VouchReceived,
        { voucherId: 'u2' },
        'u2',
      );

      expect(result).toBeNull();
      expect(repo.save).not.toHaveBeenCalled();
      expect(emit).not.toHaveBeenCalled();
    });

    it('checks the relationship from the recipient toward the actor', async () => {
      await service.create(
        'u1',
        NotificationType.VouchReceived,
        { voucherId: 'u2' },
        'u2',
      );

      expect(blockFilter.isBlockedEitherWay).toHaveBeenCalledWith('u1', 'u2');
      expect(blockFilter.isMutedBy).toHaveBeenCalledWith('u1', 'u2');
    });

    it('leaves actorless (system) notifications unfiltered', async () => {
      blockFilter.isBlockedEitherWay.mockResolvedValue(true);
      repo.save.mockResolvedValue({ id: 'n1', userId: 'u1' });

      await service.create('u1', NotificationType.PromotedToMember);

      expect(blockFilter.isBlockedEitherWay).not.toHaveBeenCalled();
      expect(repo.save).toHaveBeenCalled();
    });

    it('suppresses only the recipients who blocked the actor, not the whole fan-out', async () => {
      blockFilter.blockedUserIds.mockResolvedValue(new Set(['u1']));
      repo.save.mockResolvedValue([{ id: 'n2', userId: 'u2' }]);

      await service.createForRecipients(
        ['u1', 'u2'],
        NotificationType.NewMessage,
        { conversationId: 'c1' },
        'sender-1',
      );

      expect(repo.create).toHaveBeenCalledTimes(1);
      expect(repo.create).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'u2' }),
      );
      // One per-row NOTIFICATION_CREATED (socket) + one NOTIFICATION_BATCH_CREATED
      // (push) for the single surviving recipient.
      expect(emit).toHaveBeenCalledTimes(2);
    });

    it('drops a fan-out recipient who has muted the actor', async () => {
      // One batched `mutes` lookup: `u1` muted the actor, `u2` did not.
      muteRepo.find.mockResolvedValue([{ muterId: 'u1' }]);
      repo.save.mockResolvedValue([{ id: 'n2', userId: 'u2' }]);

      await service.createForRecipients(
        ['u1', 'u2'],
        NotificationType.NewMessage,
        { conversationId: 'c1' },
        'sender-1',
      );

      expect(muteRepo.find).toHaveBeenCalledTimes(1);
      expect(repo.create).toHaveBeenCalledTimes(1);
      expect(repo.create).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'u2' }),
      );
      // One per-row NOTIFICATION_CREATED (socket) + one NOTIFICATION_BATCH_CREATED
      // (push) for the single surviving recipient.
      expect(emit).toHaveBeenCalledTimes(2);
    });

    it('skips the write entirely when every recipient is filtered out', async () => {
      blockFilter.blockedUserIds.mockResolvedValue(new Set(['u1', 'u2']));

      await service.createForRecipients(
        ['u1', 'u2'],
        NotificationType.NewMessage,
        { conversationId: 'c1' },
        'sender-1',
      );

      expect(repo.save).not.toHaveBeenCalled();
      expect(emit).not.toHaveBeenCalled();
    });

    it('announces nothing when there are no recipients', async () => {
      await service.createForRecipients([], NotificationType.NewMessage);
      expect(repo.save).not.toHaveBeenCalled();
      expect(emit).not.toHaveBeenCalled();
    });
  });

  // The member's own per-category switch, gated at the same write time as
  // block/mute (so a suppressed row also suppresses its push).
  describe('per-category preference suppression', () => {
    it('writes nothing when the recipient disabled the category', async () => {
      notificationPreferences.isInAppEnabled.mockResolvedValue(false);

      const result = await service.create(
        'u1',
        NotificationType.EventInvite,
        { inviterId: 'u2' },
        'u2',
      );

      expect(result).toBeNull();
      expect(repo.save).not.toHaveBeenCalled();
      expect(emit).not.toHaveBeenCalled();
    });

    it('drops only the fan-out recipients who disabled the category', async () => {
      notificationPreferences.recipientsInAppEnabled.mockResolvedValue(['u2']);
      repo.save.mockResolvedValue([{ id: 'n2', userId: 'u2' }]);

      await service.createForRecipients(
        ['u1', 'u2'],
        NotificationType.CommunityReply,
        { actorId: 'sender-1' },
        'sender-1',
      );

      expect(repo.create).toHaveBeenCalledTimes(1);
      expect(repo.create).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'u2' }),
      );
      // One per-row NOTIFICATION_CREATED (socket) + one NOTIFICATION_BATCH_CREATED
      // (push) for the single surviving recipient.
      expect(emit).toHaveBeenCalledTimes(2);
    });
  });

  it('list filters to unread when requested', async () => {
    await service.list('u1', { unread: true });
    expect(repo.find).toHaveBeenCalledWith(
      // Task 13g: plus the mailbox block visibility condition on `payload`.
      // PRD-403: plus the actor block condition, keyed on `id`.
      expect.objectContaining({
        where: {
          userId: 'u1',
          id: expect.any(FindOperator),
          read: false,
          payload: expect.any(FindOperator),
        },
      }),
    );
  });

  it('returns the canonical offset envelope with an authoritative total', async () => {
    // A full page of 20 rows, with the count reporting 21 in total → the client
    // derives "there is a next page" from `page * pageSize < total`.
    repo.find.mockResolvedValue(new Array(20).fill({ id: 'n' }));
    repo.count.mockResolvedValue(21);
    const page = await service.list('u1', { page: 1 });
    expect(page.items).toHaveLength(20);
    expect(page.total).toBe(21);
    expect(page.page).toBe(1);
    expect(page.pageSize).toBe(20);
    expect(repo.find).toHaveBeenCalledWith(
      expect.objectContaining({ skip: 0, take: 20 }),
    );
  });

  it('enriches list rows with the acting member (name, slug, avatar)', async () => {
    repo.find.mockResolvedValue([
      {
        id: 'n1',
        userId: 'u1',
        type: NotificationType.ConnectionAccepted,
        payload: { byUserId: 'u2', connectionId: 'c1' },
        read: false,
        createdAt: new Date('2026-07-20T00:00:00.000Z'),
      },
    ]);
    profileRepo.find.mockResolvedValue([
      {
        userId: 'u2',
        slug: 'ines',
        firstName: 'Inês',
        lastName: 'Tavares',
        avatarUrl: null,
      },
    ]);

    const page = await service.list('u1');

    expect(profileRepo.find).toHaveBeenCalledTimes(1);
    expect(page.items[0]!.actor).toEqual(
      expect.objectContaining({ slug: 'ines', firstName: 'Inês' }),
    );
  });

  it('serves no actor avatar when the actor hid their photo (ENG-412)', async () => {
    repo.find.mockResolvedValue([
      {
        id: 'n1',
        userId: 'u1',
        type: NotificationType.ConnectionAccepted,
        payload: { byUserId: 'u2', connectionId: 'c1' },
        read: false,
        createdAt: new Date('2026-07-20T00:00:00.000Z'),
      },
    ]);
    profileRepo.find.mockResolvedValue([
      {
        userId: 'u2',
        slug: 'ines',
        firstName: 'Inês',
        lastName: 'Tavares',
        avatarUrl: 'https://lh3.googleusercontent.com/a/ines.png',
        photoVisible: false,
      },
    ]);

    const page = await service.list('u1');

    expect(page.items[0]!.actor).toEqual({
      slug: 'ines',
      firstName: 'Inês',
      lastName: 'Tavares',
      avatarUrl: null,
    });
  });

  it('leaves system notifications with a null actor and skips the profile lookup', async () => {
    repo.find.mockResolvedValue([
      {
        id: 'n1',
        userId: 'u1',
        type: NotificationType.WaitlistPromoted,
        payload: { eventId: 'e1' },
        read: false,
        createdAt: new Date('2026-07-20T00:00:00.000Z'),
      },
    ]);

    const page = await service.list('u1');

    expect(page.items[0]!.actor).toBeNull();
    expect(profileRepo.find).not.toHaveBeenCalled();
  });

  it('resolves every community kind of a page in one lookup', async () => {
    const buildRow = (id: string, communitySlug: string) => ({
      id,
      userId: 'u1',
      type: NotificationType.WaitlistPromoted,
      payload: { communitySlug },
      read: false,
      createdAt: new Date('2026-07-20T00:00:00.000Z'),
    });
    repo.find.mockResolvedValue([
      buildRow('n1', 'a'),
      buildRow('n2', 'b'),
      buildRow('n3', 'a'),
    ]);
    communityKinds.kindsForSlugs.mockResolvedValue(
      new Map([['a', CommunityKind.BookClub]]),
    );

    const page = await service.list('u1');

    expect(communityKinds.kindsForSlugs).toHaveBeenCalledTimes(1);
    expect(communityKinds.kindsForSlugs).toHaveBeenCalledWith(['a', 'b']);
    expect(page.items[0]!.payload.communityKind).toBe('book_club');
    expect(page.items[2]!.payload.communityKind).toBe('book_club');
    expect(page.items[1]!.payload).not.toHaveProperty('communityKind');
  });

  it('skips the kind lookup for a page with no community slug', async () => {
    repo.find.mockResolvedValue([
      {
        id: 'n1',
        userId: 'u1',
        type: NotificationType.WaitlistPromoted,
        payload: { eventId: 'e1' },
        read: false,
        createdAt: new Date('2026-07-20T00:00:00.000Z'),
      },
    ]);

    const page = await service.list('u1');

    expect(communityKinds.kindsForSlugs).not.toHaveBeenCalled();
    expect(page.items[0]!.payload).not.toHaveProperty('communityKind');
  });

  describe('event reminder cover photo', () => {
    const COVERED_EVENT_ID = '11111111-1111-4111-8111-111111111111';
    const UNCOVERED_EVENT_ID = '22222222-2222-4222-8222-222222222222';
    const UPLOADER_ID = '33333333-3333-4333-8333-333333333333';
    const COVER_KEY = `gathering-photos/${UPLOADER_ID}/44444444-4444-4444-8444-444444444444.jpg`;

    const buildReminderRow = (
      id: string,
      eventSlug: string,
      type: NotificationType = NotificationType.EventReminder,
    ) => ({
      id,
      userId: 'u1',
      type,
      payload: { source: 'event', eventSlug, eventTitle: 'Picnic' },
      read: false,
      createdAt: new Date('2026-12-01T00:00:00.000Z'),
    });

    beforeEach(() => {
      setImageUrlBase('https://api.test');
    });

    afterEach(() => {
      resetImageUrlBaseForTesting();
    });

    it('gives a reminder row its event cover, rendered by the event reference', async () => {
      repo.find.mockResolvedValue([
        buildReminderRow('n1', 'picnic'),
        buildReminderRow('n2', 'picnic'),
      ]);
      eventRepo.find.mockResolvedValue([
        { id: COVERED_EVENT_ID, slug: 'picnic', coverImageUrl: COVER_KEY },
      ]);

      const page = await service.list('u1');

      const expectedUrl = toImageUrlByReference(
        COVER_KEY,
        eventCoverPhotoReference(COVERED_EVENT_ID),
      );
      expect(expectedUrl).toEqual(expect.any(String));
      expect(page.items[0]!.payload.eventCoverUrl).toBe(expectedUrl);
      expect(page.items[1]!.payload.eventCoverUrl).toBe(expectedUrl);
      // SEC-04: the uploader's id inside the storage key never leaves.
      expect(String(page.items[0]!.payload.eventCoverUrl)).not.toContain(
        UPLOADER_ID,
      );
      expect(eventRepo.find).toHaveBeenCalledTimes(1);
      const [findOptions] = eventRepo.find.mock.calls[0] as [
        {
          where: { slug: FindOperator<string[]> };
          select: Record<string, boolean>;
        },
      ];
      expect(findOptions.where.slug.value).toEqual(['picnic']);
      expect(findOptions.select).toEqual({
        id: true,
        slug: true,
        coverImageUrl: true,
      });
    });

    it('passes an external https cover through unchanged', async () => {
      repo.find.mockResolvedValue([buildReminderRow('n1', 'picnic')]);
      eventRepo.find.mockResolvedValue([
        {
          id: COVERED_EVENT_ID,
          slug: 'picnic',
          coverImageUrl: 'https://images.example/picnic.jpg',
        },
      ]);

      const page = await service.list('u1');

      expect(page.items[0]!.payload.eventCoverUrl).toBe(
        'https://images.example/picnic.jpg',
      );
    });

    it('omits the key for an event with no cover and for a missing event', async () => {
      repo.find.mockResolvedValue([
        buildReminderRow('n1', 'no-cover'),
        buildReminderRow('n2', 'gone'),
      ]);
      eventRepo.find.mockResolvedValue([
        { id: UNCOVERED_EVENT_ID, slug: 'no-cover', coverImageUrl: null },
      ]);

      const page = await service.list('u1');

      expect(eventRepo.find).toHaveBeenCalledTimes(1);
      const [findOptions] = eventRepo.find.mock.calls[0] as [
        { where: { slug: FindOperator<string[]> } },
      ];
      expect(findOptions.where.slug.value).toEqual(['no-cover', 'gone']);
      expect(page.items[0]!.payload).not.toHaveProperty('eventCoverUrl');
      expect(page.items[1]!.payload).not.toHaveProperty('eventCoverUrl');
    });

    it('gives a non-reminder row with an eventSlug no cover and makes no event query', async () => {
      repo.find.mockResolvedValue([
        buildReminderRow('n1', 'picnic', NotificationType.EventAnnouncement),
      ]);

      const page = await service.list('u1');

      expect(eventRepo.find).not.toHaveBeenCalled();
      expect(page.items[0]!.payload).not.toHaveProperty('eventCoverUrl');
    });

    it('never forwards an eventCoverUrl stored in the payload', async () => {
      repo.find.mockResolvedValue([
        {
          ...buildReminderRow('n1', 'gone'),
          payload: {
            source: 'event',
            eventSlug: 'gone',
            eventTitle: 'Picnic',
            eventCoverUrl: 'https://stored.example/cover.jpg',
          },
        },
      ]);

      const page = await service.list('u1');

      expect(page.items[0]!.payload).not.toHaveProperty('eventCoverUrl');
    });

    it('makes no event query for a page with no reminder rows', async () => {
      repo.find.mockResolvedValue([
        {
          id: 'n1',
          userId: 'u1',
          type: NotificationType.WaitlistPromoted,
          payload: { eventId: 'e1' },
          read: false,
          createdAt: new Date('2026-07-20T00:00:00.000Z'),
        },
      ]);

      const page = await service.list('u1');

      expect(eventRepo.find).not.toHaveBeenCalled();
      expect(page.items[0]!.payload).not.toHaveProperty('eventCoverUrl');
    });
  });

  it('keeps pushed_at when a later event is absorbed into an unread bundle row', async () => {
    const pushedAt = new Date('2026-10-26T09:00:00.000Z');
    const setSpy = jest.fn().mockReturnThis();
    const builder = {
      update: jest.fn().mockReturnThis(),
      set: setSpy,
      whereInIds: jest.fn().mockReturnThis(),
      execute: jest.fn().mockResolvedValue(undefined),
    };
    (repo as unknown as { createQueryBuilder: jest.Mock }).createQueryBuilder =
      jest.fn().mockReturnValue(builder);
    const existing = {
      id: 'n1',
      userId: 'u1',
      type: NotificationType.StudioReleasePublished,
      payload: { subprofileId: 'persona-1', releaseId: 'release-1' },
      read: false,
      bundleKey: 'studio_release_published:persona-1',
      otherActorCount: 0,
      createdAt: new Date('2026-10-26T09:00:00.000Z'),
      pushedAt,
    };
    repo.find.mockResolvedValue([existing]);

    await service.createForRecipients(
      ['u1'],
      NotificationType.StudioReleasePublished,
      { subprofileId: 'persona-1', releaseId: 'release-2' },
    );

    expect(setSpy).toHaveBeenCalledTimes(1);
    const written = setSpy.mock.calls[0]![0] as Record<string, unknown>;
    expect(written).not.toHaveProperty('pushedAt');
    expect(written).toHaveProperty('createdAt');
    expect(existing.pushedAt).toBe(pushedAt);
    expect(repo.save).not.toHaveBeenCalled();
  });

  it('unreadCount counts unread notifications for the owner', async () => {
    repo.count.mockResolvedValue(4);
    await expect(service.unreadCount('u1')).resolves.toBe(4);
    expect(repo.count).toHaveBeenCalledWith({
      where: {
        userId: 'u1',
        id: expect.any(FindOperator),
        read: false,
        payload: expect.any(FindOperator),
      },
    });
  });

  // PRD-403: a row written before a block stays out of the bell and the
  // badge while the block stands, whichever member placed it.
  describe('read-time actor block filter', () => {
    type IdCondition = { id: FindOperator<unknown> };
    const expectedCondition = visibleThroughActorBlocks('u1');
    const expectActorBlockCondition = (condition: FindOperator<unknown>) => {
      expect(condition).toBeInstanceOf(FindOperator);
      expect(condition.getSql?.('Notification.id')).toBe(
        expectedCondition.getSql?.('Notification.id'),
      );
      expect(condition.objectLiteralParameters).toEqual(
        expectedCondition.objectLiteralParameters,
      );
    };

    it('filters the list and its total through the actor block condition', async () => {
      await service.list('u1');

      const [findOptions] = repo.find.mock.calls[0] as [{ where: IdCondition }];
      const [countOptions] = repo.count.mock.calls[0] as [
        { where: IdCondition },
      ];
      expectActorBlockCondition(findOptions.where.id);
      expectActorBlockCondition(countOptions.where.id);
    });

    it('applies the identical condition to the unread badge, so it never counts a row the list hides', async () => {
      await service.list('u1', { unread: true });
      await service.unreadCount('u1');

      const [listOptions] = repo.find.mock.calls[0] as [
        { where: Record<string, unknown> & IdCondition },
      ];
      const [badgeOptions] = repo.count.mock.calls[1] as [
        { where: Record<string, unknown> & IdCondition },
      ];
      expectActorBlockCondition(badgeOptions.where.id);
      expect(badgeOptions.where.id.getSql?.('Notification.id')).toBe(
        listOptions.where.id.getSql?.('Notification.id'),
      );
    });

    it('checks the block in both directions: the reader blocked the actor, or the actor blocked the reader', async () => {
      await service.unreadCount('u1');

      const [badgeOptions] = repo.count.mock.calls[0] as [
        { where: IdCondition },
      ];
      const sql = badgeOptions.where.id.getSql?.('Notification.id') ?? '';
      expect(sql).toMatch(
        /SELECT "__actor_block"\."blocked_id"::text FROM "blocks" "__actor_block"\s+WHERE "__actor_block"\."blocker_id" = :actorBlockReaderUserId/,
      );
      expect(sql).toMatch(
        /SELECT "__actor_block"\."blocker_id"::text FROM "blocks" "__actor_block"\s+WHERE "__actor_block"\."blocked_id" = :actorBlockReaderUserId/,
      );
      expect(badgeOptions.where.id.objectLiteralParameters).toEqual({
        actorBlockReaderUserId: 'u1',
      });
    });

    it('marks all read through the same condition, so rows an unblock brings back are still unread', async () => {
      await service.markAllRead('u1');

      const [criteria] = repo.update.mock.calls[0] as [IdCondition];
      expectActorBlockCondition(criteria.id);
    });

    it('hides rows without deleting them, so they come back once the block is lifted', async () => {
      // The condition reads the live `blocks` table on every query and the
      // reads never write, so removing the block row is all it takes for the
      // next read to return the rows again.
      await service.list('u1');
      await service.unreadCount('u1');
      await service.list('u1');

      expect(repo.delete).not.toHaveBeenCalled();
      expect(repo.update).not.toHaveBeenCalled();
      const [firstRead] = repo.find.mock.calls[0] as [{ where: IdCondition }];
      const [laterRead] = repo.find.mock.calls[1] as [{ where: IdCondition }];
      expect(laterRead.where.id.getSql?.('Notification.id')).toBe(
        firstRead.where.id.getSql?.('Notification.id'),
      );
      expect(firstRead.where.id.getSql?.('Notification.id')).toContain(
        'FROM "blocks"',
      );
    });
  });

  describe('markAllRead', () => {
    it('marks every unread row of the caller read', async () => {
      const result = await service.markAllRead('u1');

      const [criteria, patch] = repo.update.mock.calls[0] as [
        Record<string, unknown>,
        Record<string, unknown>,
      ];
      expect(criteria).toMatchObject({ userId: 'u1', read: false });
      expect(patch).toEqual({ read: true });
      expect(result).toEqual({ ok: true });
    });

    // CW-22: without this filter, a row a mailbox block currently hides from
    // `list`/`unreadCount` still got marked read here, so lifting the block
    // later resurfaced a row the member never actually saw, already marked
    // read.
    it('composes the same mailbox block visibility filter list and unreadCount use, on the payload column', async () => {
      await service.markAllRead('u1');

      const [criteria] = repo.update.mock.calls[0] as [
        { payload: FindOperator<unknown> },
      ];
      const expectedCondition = visibleThroughMailboxSeatRules('u1');
      expect(criteria.payload).toBeInstanceOf(FindOperator);
      expect(criteria.payload.getSql?.('Notification.payload')).toBe(
        expectedCondition.getSql?.('Notification.payload'),
      );
      expect(criteria.payload.objectLiteralParameters).toEqual(
        expectedCondition.objectLiteralParameters,
      );
    });
  });

  it('markRead 404s when nothing was updated', async () => {
    repo.update.mockResolvedValue({ affected: 0 });
    await expect(service.markRead('n1', 'u1')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('markRead scopes to the owner', async () => {
    await service.markRead('n1', 'u1');
    expect(repo.update).toHaveBeenCalledWith(
      { id: 'n1', userId: 'u1' },
      { read: true },
    );
  });

  // PRD-224. Dismiss deletes the row for good, so the two things that matter
  // are that it is scoped to the caller and that a miss is a 404 rather than a
  // silent success somebody could probe with.
  it('dismiss deletes the row, scoped to the owner', async () => {
    await expect(service.dismiss('n1', 'u1')).resolves.toEqual({ ok: true });
    expect(repo.delete).toHaveBeenCalledWith({ id: 'n1', userId: 'u1' });
  });

  it("dismiss 404s when the row is not the caller's", async () => {
    repo.delete.mockResolvedValue({ affected: 0 });
    await expect(service.dismiss('n1', 'someone-else')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  // The bell's X hides the row from the dropdown and keeps it for the
  // /notifications page, so it is an update scoped to the caller that leaves
  // the row in place. It marks the row read in the same write so the badge
  // stays in step with the dropdown.
  describe('hide', () => {
    it('stamps hiddenFromBellAt and marks the row read, scoped to the owner', async () => {
      await expect(service.hide('n1', 'u1')).resolves.toEqual({ ok: true });
      expect(repo.update).toHaveBeenCalledWith(
        { id: 'n1', userId: 'u1' },
        { read: true, hiddenFromBellAt: expect.any(Date) },
      );
      expect(repo.delete).not.toHaveBeenCalled();
    });

    it("404s when the row is not the caller's", async () => {
      repo.update.mockResolvedValue({ affected: 0 });
      await expect(service.hide('n1', 'someone-else')).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it('returns ok again for a row the caller already hid', async () => {
      await service.hide('n1', 'u1');
      await expect(service.hide('n1', 'u1')).resolves.toEqual({ ok: true });
      expect(repo.update).toHaveBeenCalledTimes(2);
    });
  });

  // The member's other tabs and devices learn about a read or dismiss only
  // through this event, which the chat gateway relays as
  // `notification:changed`. It fires after a write that touched a row, and
  // stays silent when nothing changed.
  describe('NOTIFICATION_STATE_CHANGED announcements', () => {
    it('markRead announces the change to the owner', async () => {
      await service.markRead('n1', 'u1');
      expect(emit).toHaveBeenCalledWith(NOTIFICATION_STATE_CHANGED, {
        userId: 'u1',
      });
    });

    it('markRead stays silent on the 404 path', async () => {
      repo.update.mockResolvedValue({ affected: 0 });
      await expect(service.markRead('n1', 'u1')).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(emit).not.toHaveBeenCalled();
    });

    it('markAllRead announces the change when rows were marked', async () => {
      await service.markAllRead('u1');
      expect(emit).toHaveBeenCalledWith(NOTIFICATION_STATE_CHANGED, {
        userId: 'u1',
      });
    });

    it('markAllRead stays silent when there was nothing unread', async () => {
      repo.update.mockResolvedValue({ affected: 0 });
      await expect(service.markAllRead('u1')).resolves.toEqual({ ok: true });
      expect(emit).not.toHaveBeenCalled();
    });

    it('dismiss announces the change to the owner', async () => {
      await service.dismiss('n1', 'u1');
      expect(emit).toHaveBeenCalledWith(NOTIFICATION_STATE_CHANGED, {
        userId: 'u1',
      });
    });

    it('dismiss stays silent on the 404 path', async () => {
      repo.delete.mockResolvedValue({ affected: 0 });
      await expect(service.dismiss('n1', 'u1')).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(emit).not.toHaveBeenCalled();
    });

    it('hide announces the change to the owner', async () => {
      await service.hide('n1', 'u1');
      expect(emit).toHaveBeenCalledWith(NOTIFICATION_STATE_CHANGED, {
        userId: 'u1',
      });
    });

    it('hide stays silent on the 404 path', async () => {
      repo.update.mockResolvedValue({ affected: 0 });
      await expect(service.hide('n1', 'u1')).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(emit).not.toHaveBeenCalled();
    });
  });
});
