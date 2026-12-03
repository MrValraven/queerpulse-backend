import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { DataSource, IsNull, Repository } from 'typeorm';
import { ConnectionsService } from '../connections/connections.service';
import { BlockFilterService } from '../social/block-filter.service';
import {
  GROUP_ADD_REFUSED_CODE,
  GROUP_ADMIN_REMOVAL_NEEDS_OWNER_CODE,
  GROUP_DISSOLVED_CODE,
  GROUP_FULL_CODE,
  GROUP_MEMBER_NOT_FOUND_CODE,
  GROUP_OWNER_NOT_REMOVABLE_CODE,
  GROUP_OWNER_ROLE_LOCKED_CODE,
  GROUP_REMOVE_SELF_CODE,
  GROUP_ROLE_SELF_CODE,
  GROUP_ADD_NOT_CONNECTED_CODE,
  GROUP_CANDIDATE_NOT_FOUND_CODE,
  GROUP_MEMBERS_REQUIRED_CODE,
  GROUP_NAME_REQUIRED_CODE,
  GROUP_NO_NEW_MEMBERS_CODE,
  GROUP_OWNER_REQUIRED_CODE,
  GROUP_ROLE_INVALID_CODE,
  GROUP_TRANSFER_SELF_CODE,
  NOT_GROUP_CONVERSATION_CODE,
  GroupsService,
} from './groups.service';
import { GROUP_MEMBERSHIP_ENDED_CODE } from './messages.service';
import { GROUP_ROLE_REQUIRED_CODE } from './message-annotations.service';
import { MessagingCoreService } from './messaging-core.service';
import {
  CONVERSATION_CREATED,
  CONVERSATION_MEMBERSHIP_REVOKED,
} from './messaging.events';
import {
  ConversationParticipant,
  ConversationRole,
} from './entities/conversation-participant.entity';
import { Conversation, ConversationKind } from './entities/conversation.entity';
import { GroupInvite, GroupInviteStatus } from './entities/group-invite.entity';
import { Message, MessageKind } from './entities/message.entity';
import { Profile } from '../users/entities/profile.entity';
import { Identity } from '../identities/entities/identity.entity';
import {
  resetImageUrlBaseForTesting,
  setImageUrlBase,
} from '../common/image-url';

// M1 (storage-key impersonation): the group photo is a shared-upload surface
// (any owner/admin of the group edits the same conversation), so the
// interceptor exempts it and `updateGroup` draws the line via
// `assertNoForeignUploadIntroduced` — a foreign photo key is allowed only when
// it is already the stored value (an admin's no-op re-save); pointing the field
// at a NEW foreign upload is refused.
describe('GroupsService.updateGroup foreign photo ownership (M1)', () => {
  const ACTOR_ID = '11111111-1111-1111-1111-111111111111';
  const OTHER_ID = '22222222-2222-2222-2222-222222222222';
  const FILE_SEGMENT = '33333333-3333-3333-3333-333333333333';
  // A well-formed key whose embedded owner segment is NOT the actor.
  const FOREIGN_PHOTO = `group-avatars/${OTHER_ID}/${FILE_SEGMENT}.jpg`;

  let service: GroupsService;
  let conversations: { findOne: jest.Mock; save: jest.Mock };
  let participants: { find: jest.Mock };
  let profiles: { find: jest.Mock };
  let core: {
    requireParticipant: jest.Mock;
    lastMessagesByConversation: jest.Mock;
    unreadCountsByConversation: jest.Mock;
    buildMemberSummaries: jest.Mock;
    buildMemberPreview: jest.Mock;
    reactionSummariesByMessage: jest.Mock;
    buildLastMessagePreview: jest.Mock;
    groupCapabilities: jest.Mock;
    hasUnreadMentionByConversation: jest.Mock;
  };
  let mediaCropService: { getMany: jest.Mock };
  // SEC-26: the roster's blocked-either-way read.
  let rosterBlockFilter: { blockedUserIds: jest.Mock };

  const makeGroup = (avatarUrl: string | null): Conversation =>
    ({
      id: 'c1',
      kind: ConversationKind.Group,
      title: 'Book club',
      avatarUrl,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
    }) as unknown as Conversation;

  beforeEach(() => {
    conversations = {
      findOne: jest.fn(),
      save: jest.fn((convo: unknown) => Promise.resolve(convo)),
    };
    participants = {
      find: jest
        .fn()
        .mockResolvedValue([{ userId: ACTOR_ID, clearedAt: null }]),
    };
    profiles = { find: jest.fn().mockResolvedValue([]) };
    core = {
      // An admin of the group (meets the Admin role gate).
      requireParticipant: jest
        .fn()
        .mockResolvedValue({ role: ConversationRole.Admin, leftAt: null }),
      lastMessagesByConversation: jest.fn().mockResolvedValue(new Map()),
      unreadCountsByConversation: jest.fn().mockResolvedValue(new Map()),
      buildMemberSummaries: jest.fn().mockReturnValue([]),
      // ENG-253: `toGroupConversationResponse` calls this unconditionally too.
      buildMemberPreview: jest.fn().mockReturnValue([]),
      reactionSummariesByMessage: jest.fn().mockResolvedValue(new Map()),
      buildLastMessagePreview: jest.fn().mockReturnValue(null),
      groupCapabilities: jest.fn().mockReturnValue({}),
      // PRD-348: `toGroupConversationResponse` calls this unconditionally.
      hasUnreadMentionByConversation: jest.fn().mockResolvedValue(new Map()),
    };
    mediaCropService = { getMany: jest.fn().mockResolvedValue(new Map()) };
    rosterBlockFilter = {
      blockedUserIds: jest.fn().mockResolvedValue(new Set<string>()),
    };

    service = new GroupsService(
      conversations as unknown as Repository<Conversation>,
      participants as unknown as Repository<ConversationParticipant>,
      {} as unknown as Repository<Message>,
      profiles as unknown as Repository<Profile>,
      core as unknown as MessagingCoreService,
      {} as never,
      {} as never,
      {} as never,
      rosterBlockFilter as never,
      mediaCropService as never,
      // PRD-364: `PreferencesService`. `toGroupConversationResponse` reads
      // the roster's read-receipt sharing through it on every successful
      // `updateGroup`; `buildMemberSummaries`, its only consumer, is itself
      // mocked above, so an empty map is enough.
      {
        getMessagingPrivacyForUsers: jest.fn().mockResolvedValue(new Map()),
      } as never,
      // PRD-353: `GroupInvite` repository, unused by `updateGroup` (this
      // spec's caller row carries no `role`, so `toGroupConversationResponse`'s
      // `canSeePendingInvites` gate is always false here).
      { find: jest.fn().mockResolvedValue([]) } as never,
      // Task 8: `IdentitiesService`, unused by `updateGroup` (this spec's
      // only path under test stops well before `insertSystemMessage` or
      // `createGroup`).
      {} as never,
    );
    // The group mapper resolves the photo through `toImageUrl`, which throws
    // `Service temporarily unavailable` when the base was never wired — and
    // every fixture here carries a storage key.
    setImageUrlBase('https://api.test');
  });

  afterEach(() => {
    resetImageUrlBaseForTesting();
  });

  it('lets an admin re-save the unchanged foreign photo already stored', async () => {
    conversations.findOne.mockResolvedValue(makeGroup(FOREIGN_PHOTO));
    await expect(
      service.updateGroup('c1', ACTOR_ID, { avatarUrl: FOREIGN_PHOTO }),
    ).resolves.toBeDefined();
    // Unchanged: no write, no impersonation.
    expect(conversations.save).not.toHaveBeenCalled();
  });

  it('hands the roster the members blocked either way with the caller (SEC-26)', async () => {
    const BLOCKED_ID = 'blocked-member';
    conversations.findOne.mockResolvedValue(makeGroup(FOREIGN_PHOTO));
    participants.find.mockResolvedValue([
      { userId: ACTOR_ID, clearedAt: null, leftAt: null },
      { userId: BLOCKED_ID, clearedAt: null, leftAt: null },
    ]);
    rosterBlockFilter.blockedUserIds.mockResolvedValue(new Set([BLOCKED_ID]));

    await service.updateGroup('c1', ACTOR_ID, { avatarUrl: FOREIGN_PHOTO });

    expect(rosterBlockFilter.blockedUserIds).toHaveBeenCalledWith(ACTOR_ID, [
      ACTOR_ID,
      BLOCKED_ID,
    ]);
    expect(core.buildMemberSummaries).toHaveBeenCalledWith(
      expect.any(Array),
      expect.any(Map),
      ACTOR_ID,
      expect.any(Map),
      new Set([BLOCKED_ID]),
      expect.anything(),
    );
  });

  it('rejects an admin introducing a new foreign photo key', async () => {
    conversations.findOne.mockResolvedValue(makeGroup(null));
    await expect(
      service.updateGroup('c1', ACTOR_ID, { avatarUrl: FOREIGN_PHOTO }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(conversations.save).not.toHaveBeenCalled();
  });
});

// Messaging scan section 8 (Groups): transfer ownership, dissolve, the
// ENG-239 cap, the PRD-354 add gate, and PRD-355 role-change pills.
describe('GroupsService, section 8 (Groups)', () => {
  const OWNER_ID = '10000000-0000-4000-8000-000000000001';
  const ADMIN_ID = '10000000-0000-4000-8000-000000000002';
  const MEMBER_ID = '10000000-0000-4000-8000-000000000003';
  const CONVERSATION_ID = 'g1';

  let service: GroupsService;
  let conversations: {
    findOne: jest.Mock;
    save: jest.Mock;
    update: jest.Mock;
  };
  let participants: {
    find: jest.Mock;
    findOne: jest.Mock;
    createQueryBuilder: jest.Mock;
  };
  let profiles: { find: jest.Mock };
  let core: {
    requireParticipant: jest.Mock;
    lastMessagesByConversation: jest.Mock;
    unreadCountsByConversation: jest.Mock;
    buildMemberSummaries: jest.Mock;
    buildMemberPreview: jest.Mock;
    reactionSummariesByMessage: jest.Mock;
    buildLastMessagePreview: jest.Mock;
    groupCapabilities: jest.Mock;
    hasUnreadMentionByConversation: jest.Mock;
    buildPostResult: jest.Mock;
    assertInitiatorIsProfile: jest.Mock;
  };
  let manager: {
    create: jest.Mock;
    save: jest.Mock;
    update: jest.Mock;
    find: jest.Mock;
    findOne: jest.Mock;
    count: jest.Mock;
    query: jest.Mock;
  };
  let dataSource: { transaction: jest.Mock };
  let eventEmitter: { emit: jest.Mock };
  let connectionsService: { acceptedConnectionsAmong: jest.Mock };
  let blockFilter: {
    blockedAgainstAnyOf: jest.Mock;
    blockedUserIds: jest.Mock;
  };
  let mediaCropService: { getMany: jest.Mock };
  let preferencesService: {
    getMessagingPrivacyForUsers: jest.Mock;
    getGroupAddPolicyForUsers: jest.Mock;
  };
  let groupInvites: { find: jest.Mock };
  let identities: { resolveProfileIdentityId: jest.Mock };

  /** Task 8: each actor's own profile identity, distinct per user id so a
   *  test asserting a stamped `senderIdentityId` fails if the wrong actor's
   *  identity ever landed on the pill. */
  const profileIdentityOf = (userId: string): string =>
    `profile-identity-of-${userId}`;

  /** An active, non-dissolved group, mutated in place by a write under test
   *  exactly like the real `Conversation` row is, so a later
   *  `toGroupConversationResponse` call reads the post-write state. */
  const activeGroup = (): Conversation =>
    ({
      id: CONVERSATION_ID,
      kind: ConversationKind.Group,
      title: 'Book club',
      avatarUrl: null,
      description: null,
      inviteToken: null,
      dissolvedAt: null,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
    }) as unknown as Conversation;

  const participantRow = (
    overrides: Partial<ConversationParticipant>,
  ): ConversationParticipant =>
    ({
      id: `p-${String(overrides.userId)}`,
      leftAt: null,
      clearedAt: null,
      removedBy: null,
      lastReadAt: null,
      deliveredAt: null,
      muted: false,
      mutedUntil: null,
      pinnedAt: null,
      favoritedAt: null,
      markedUnreadAt: null,
      role: ConversationRole.Member,
      ...overrides,
    }) as unknown as ConversationParticipant;

  beforeEach(() => {
    manager = {
      create: jest.fn((_entity: unknown, data: unknown) => ({
        ...(data as object),
      })),
      save: jest.fn((entity: unknown) =>
        Promise.resolve({
          id: 'pill-1',
          createdAt: new Date('2026-02-01T00:00:00.000Z'),
          ...(entity as object),
        }),
      ),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      find: jest.fn().mockResolvedValue([]),
      // ENG-239: `addMembers`' in-transaction cap re-check reads the
      // conversation under a row lock and re-counts the active roster.
      // Defaults keep every existing seat-path test under the cap.
      findOne: jest.fn().mockResolvedValue({ id: CONVERSATION_ID }),
      count: jest.fn().mockResolvedValue(0),
      // PRD-400: `readGroupJoinHistoryFloor`'s clock reading for a new seat.
      query: jest
        .fn()
        .mockResolvedValue([
          { floorInstant: new Date('2026-01-31T23:59:59.999Z') },
        ]),
    };
    dataSource = {
      transaction: jest.fn(
        async (callback: (m: typeof manager) => Promise<unknown>) =>
          callback(manager),
      ),
    };
    conversations = {
      findOne: jest.fn().mockResolvedValue(activeGroup()),
      save: jest.fn((convo: unknown) => Promise.resolve(convo)),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    participants = {
      find: jest
        .fn()
        .mockResolvedValue([
          participantRow({ userId: OWNER_ID, role: ConversationRole.Owner }),
        ]),
      findOne: jest.fn(),
      // `broadcastPill`'s post-pill unarchive step
      // (`.update().set().where().andWhere().execute()`).
      createQueryBuilder: jest.fn(() => {
        const qb: Record<string, jest.Mock> = {};
        const self = (): typeof qb => qb;
        qb.update = jest.fn(self);
        qb.set = jest.fn(self);
        qb.where = jest.fn(self);
        qb.andWhere = jest.fn(self);
        qb.execute = jest.fn().mockResolvedValue({});
        return qb;
      }),
    };
    profiles = { find: jest.fn().mockResolvedValue([]) };
    core = {
      requireParticipant: jest
        .fn()
        .mockResolvedValue(
          participantRow({ userId: OWNER_ID, role: ConversationRole.Owner }),
        ),
      lastMessagesByConversation: jest.fn().mockResolvedValue(new Map()),
      unreadCountsByConversation: jest.fn().mockResolvedValue(new Map()),
      buildMemberSummaries: jest.fn().mockReturnValue([]),
      // ENG-253: `toGroupConversationResponse` calls this unconditionally too.
      buildMemberPreview: jest.fn().mockReturnValue([]),
      reactionSummariesByMessage: jest.fn().mockResolvedValue(new Map()),
      buildLastMessagePreview: jest.fn().mockReturnValue(null),
      groupCapabilities: jest.fn().mockReturnValue({}),
      hasUnreadMentionByConversation: jest.fn().mockResolvedValue(new Map()),
      // The broadcast is best-effort (wrapped in try/catch in
      // `GroupsService`); a bare stub is enough for these tests, none of
      // which assert on the socket payload itself.
      buildPostResult: jest
        .fn()
        .mockResolvedValue({ view: {}, response: { systemEvent: null } }),
      // Task 8: `createGroup`'s reply-only guard. Every actor here starts a
      // group as themselves, so the stub always allows it.
      assertInitiatorIsProfile: jest.fn().mockResolvedValue(undefined),
    };
    eventEmitter = { emit: jest.fn() };
    connectionsService = {
      acceptedConnectionsAmong: jest
        .fn()
        .mockResolvedValue(new Set([MEMBER_ID, ADMIN_ID])),
    };
    blockFilter = {
      blockedAgainstAnyOf: jest.fn().mockResolvedValue(new Set<string>()),
      // SEC-26: the group roster's blocked-either-way read.
      blockedUserIds: jest.fn().mockResolvedValue(new Set<string>()),
    };
    mediaCropService = { getMany: jest.fn().mockResolvedValue(new Map()) };
    preferencesService = {
      getMessagingPrivacyForUsers: jest.fn().mockResolvedValue(new Map()),
      // PRD-353: seat-or-invite split in `addMembers`/`createGroup`: an
      // empty map reads as `connections` for every candidate (the default),
      // matching every test below's pre-existing "always seated" expectation.
      getGroupAddPolicyForUsers: jest.fn().mockResolvedValue(new Map()),
    };
    // PRD-353: read-only in `toGroupConversationResponse`'s `pendingInvites`
    // (an owner/admin caller reaches this); writes in `addMembers`/
    // `createGroup`/`leaveGroup`/`dissolveGroup` go through `manager` instead.
    groupInvites = { find: jest.fn().mockResolvedValue([]) };
    // Task 8: `insertSystemMessage` stamps every pill's `senderIdentityId`
    // with the actor's own profile identity, resolved through here.
    identities = {
      resolveProfileIdentityId: jest
        .fn()
        .mockImplementation((userId: string) =>
          Promise.resolve(profileIdentityOf(userId)),
        ),
    };

    service = new GroupsService(
      conversations as unknown as Repository<Conversation>,
      participants as unknown as Repository<ConversationParticipant>,
      // `postSystemMessage` (used by `updateGroup`) reaches the transaction
      // manager through `this.messages.manager`, the SAME manager every
      // transactional write below shares, mirroring the real
      // `Repository.manager === DataSource.manager` relationship.
      { manager } as unknown as Repository<Message>,
      profiles as unknown as Repository<Profile>,
      core as unknown as MessagingCoreService,
      dataSource as unknown as DataSource,
      eventEmitter as unknown as EventEmitter2,
      connectionsService as unknown as ConnectionsService,
      blockFilter as unknown as BlockFilterService,
      mediaCropService as never,
      preferencesService as never,
      groupInvites as never,
      identities as never,
    );
    setImageUrlBase('https://api.test');
  });

  afterEach(() => {
    resetImageUrlBaseForTesting();
  });

  describe('transferOwnership (DES-228)', () => {
    it('transfers ownership in one transaction and posts an owner_changed pill', async () => {
      participants.findOne.mockResolvedValue(
        participantRow({ userId: MEMBER_ID }),
      );

      const result = await service.transferOwnership(
        CONVERSATION_ID,
        OWNER_ID,
        MEMBER_ID,
      );

      expect(result).toBeDefined();
      expect(manager.update).toHaveBeenCalledWith(
        ConversationParticipant,
        { id: `p-${MEMBER_ID}` },
        { role: ConversationRole.Owner },
      );
      expect(manager.update).toHaveBeenCalledWith(
        ConversationParticipant,
        { id: `p-${OWNER_ID}` },
        { role: ConversationRole.Admin },
      );
      const savedPill = (
        manager.save.mock.calls as [{ systemEvent: unknown }][]
      ).find(
        ([entity]) =>
          (entity.systemEvent as { type?: string } | undefined)?.type ===
          'owner_changed',
      );
      expect(savedPill).toBeDefined();
      const [[{ systemEvent }]] = [savedPill!];
      expect(systemEvent).toEqual({
        type: 'owner_changed',
        actorId: OWNER_ID,
        targetId: MEMBER_ID,
      });
    });

    it('rejects a non-owner (SERVER-AUTHORITATIVE re-check)', async () => {
      core.requireParticipant.mockResolvedValue(
        participantRow({ userId: ADMIN_ID, role: ConversationRole.Admin }),
      );
      await expect(
        service.transferOwnership(CONVERSATION_ID, ADMIN_ID, MEMBER_ID),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });
  });

  describe('dissolveGroup (PRD-357)', () => {
    it('writes the pill first, severs every active participant strictly after it, and clears the invite link', async () => {
      manager.find.mockResolvedValueOnce([
        { userId: OWNER_ID },
        { userId: MEMBER_ID },
      ]);

      const result = await service.dissolveGroup(CONVERSATION_ID, OWNER_ID);

      expect(result).toBeDefined();
      expect(manager.update).toHaveBeenCalledWith(
        Conversation,
        { id: CONVERSATION_ID },
        {
          dissolvedAt: expect.any(Date),
          inviteToken: null,
          inviteTokenExpiresAt: null,
        },
      );
      expect(manager.update).toHaveBeenCalledWith(
        ConversationParticipant,
        expect.objectContaining({ conversationId: CONVERSATION_ID }),
        { leftAt: expect.any(Date) },
      );
      expect(manager.update).toHaveBeenCalledWith(
        GroupInvite,
        expect.objectContaining({
          conversationId: CONVERSATION_ID,
          status: GroupInviteStatus.Pending,
        }),
        { status: GroupInviteStatus.Revoked, respondedAt: expect.any(Date) },
      );
      // The leftAt written for every severed participant is strictly AFTER
      // the pill's own createdAt.
      const dissolveCall = manager.update.mock.calls.find(
        ([entity]) => entity === Conversation,
      )! as [unknown, unknown, { dissolvedAt: Date }];
      const leftAtCall = manager.update.mock.calls.find(
        ([entity]) => entity === ConversationParticipant,
      )! as [unknown, unknown, { leftAt: Date }];
      expect(leftAtCall[2].leftAt.getTime()).toBeGreaterThan(
        dissolveCall[2].dissolvedAt.getTime(),
      );
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        'conversation.membership.revoked',
        expect.objectContaining({
          conversationId: CONVERSATION_ID,
          userIds: [OWNER_ID, MEMBER_ID],
        }),
      );
    });

    it('rejects a non-owner and a repeat dissolve (GROUP_DISSOLVED)', async () => {
      core.requireParticipant.mockResolvedValue(
        participantRow({ userId: ADMIN_ID, role: ConversationRole.Admin }),
      );
      await expect(
        service.dissolveGroup(CONVERSATION_ID, ADMIN_ID),
      ).rejects.toBeInstanceOf(ForbiddenException);

      core.requireParticipant.mockResolvedValue(
        participantRow({ userId: OWNER_ID, role: ConversationRole.Owner }),
      );
      conversations.findOne.mockResolvedValue({
        ...activeGroup(),
        dissolvedAt: new Date('2026-01-02T00:00:00.000Z'),
      });
      await expect(
        service.dissolveGroup(CONVERSATION_ID, OWNER_ID),
      ).rejects.toMatchObject({
        response: expect.objectContaining({ code: GROUP_DISSOLVED_CODE }),
      });
    });
  });

  describe('ENG-239: MAX_GROUP_MEMBERS cap', () => {
    it('refuses addMembers with GROUP_FULL once the active roster is at capacity', async () => {
      const fullRoster = Array.from({ length: 256 }, (_, index) =>
        participantRow({ userId: `active-${index}` }),
      );
      participants.find.mockResolvedValueOnce(fullRoster);
      profiles.find.mockResolvedValueOnce([
        { userId: MEMBER_ID, slug: 'newcomer' },
      ]);

      await expect(
        service.addMembers(CONVERSATION_ID, OWNER_ID, ['newcomer']),
      ).rejects.toMatchObject({
        response: expect.objectContaining({ code: GROUP_FULL_CODE }),
      });
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    it('rejects an over-cap createGroup before ever opening a transaction', async () => {
      profiles.find.mockResolvedValueOnce(
        Array.from({ length: 256 }, (_, index) => ({
          userId: `member-${index}`,
          slug: `member-${index}`,
        })),
      );

      await expect(
        service.createGroup(
          OWNER_ID,
          'Huge group',
          Array.from({ length: 256 }, (_, index) => `member-${index}`),
        ),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    // Item 6: the pre-transaction count above is only a fast fail; the
    // active roster is re-counted INSIDE the transaction, under a row lock,
    // immediately before seating, so a roster that grew in between still
    // refuses GROUP_FULL instead of seating a 257th member.
    it('refuses GROUP_FULL from the in-transaction re-check even when the pre-check passed', async () => {
      profiles.find.mockResolvedValueOnce([
        { userId: MEMBER_ID, slug: 'newcomer' },
      ]);
      manager.count.mockResolvedValueOnce(256);

      await expect(
        service.addMembers(CONVERSATION_ID, OWNER_ID, ['newcomer']),
      ).rejects.toMatchObject({
        response: expect.objectContaining({ code: GROUP_FULL_CODE }),
      });
      expect(manager.findOne).toHaveBeenCalledWith(
        Conversation,
        expect.objectContaining({
          where: { id: CONVERSATION_ID },
          lock: { mode: 'pessimistic_write' },
        }),
      );
      expect(manager.save).not.toHaveBeenCalledWith(
        expect.objectContaining({ userId: MEMBER_ID }),
      );
    });
  });

  describe('PRD-354: the add gate refuses a block with ANY active member', () => {
    it('refuses with GROUP_ADD_REFUSED, never naming who blocked whom', async () => {
      participants.find.mockResolvedValueOnce([
        participantRow({ userId: OWNER_ID, role: ConversationRole.Owner }),
        participantRow({ userId: ADMIN_ID, role: ConversationRole.Admin }),
      ]);
      profiles.find.mockResolvedValueOnce([
        { userId: MEMBER_ID, slug: 'blocked-candidate' },
      ]);
      // Blocked with the EXISTING admin, not the adder, still refused.
      blockFilter.blockedAgainstAnyOf.mockResolvedValueOnce(
        new Set([MEMBER_ID]),
      );

      await expect(
        service.addMembers(CONVERSATION_ID, OWNER_ID, ['blocked-candidate']),
      ).rejects.toMatchObject({
        response: expect.objectContaining({ code: GROUP_ADD_REFUSED_CODE }),
      });
      expect(blockFilter.blockedAgainstAnyOf).toHaveBeenCalledWith(
        [MEMBER_ID],
        expect.arrayContaining([OWNER_ID, ADMIN_ID]),
      );
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });
  });

  describe('PRD-355: role-change pills', () => {
    it('posts member_promoted when the owner promotes a member to admin', async () => {
      participants.findOne.mockResolvedValue(
        participantRow({ userId: MEMBER_ID, role: ConversationRole.Member }),
      );

      await service.changeMemberRole(
        CONVERSATION_ID,
        OWNER_ID,
        MEMBER_ID,
        ConversationRole.Admin,
      );

      expect(manager.update).toHaveBeenCalledWith(
        ConversationParticipant,
        { id: `p-${MEMBER_ID}` },
        { role: ConversationRole.Admin },
      );
      const [firstSaveCall] = manager.save.mock.calls;
      if (!firstSaveCall) {
        throw new Error('expected a system pill to be saved');
      }
      const savedPill = firstSaveCall[0] as {
        systemEvent: { type: string; actorId: string; targetId: string };
      };
      expect(savedPill.systemEvent).toEqual({
        type: 'member_promoted',
        actorId: OWNER_ID,
        targetId: MEMBER_ID,
      });
    });

    it('posts member_demoted when the owner demotes an admin to member', async () => {
      participants.findOne.mockResolvedValue(
        participantRow({ userId: ADMIN_ID, role: ConversationRole.Admin }),
      );

      await service.changeMemberRole(
        CONVERSATION_ID,
        OWNER_ID,
        ADMIN_ID,
        ConversationRole.Member,
      );

      const [firstSaveCall] = manager.save.mock.calls;
      if (!firstSaveCall) {
        throw new Error('expected a system pill to be saved');
      }
      const savedPill = firstSaveCall[0] as { systemEvent: { type: string } };
      expect(savedPill.systemEvent.type).toBe('member_demoted');
    });
  });

  describe('Task 8: system pills stamp the actor profile identity', () => {
    it('stamps the actor profile identity on a group system pill', async () => {
      participants.findOne.mockResolvedValue(
        participantRow({ userId: MEMBER_ID, role: ConversationRole.Member }),
      );

      await service.changeMemberRole(
        CONVERSATION_ID,
        OWNER_ID,
        MEMBER_ID,
        ConversationRole.Admin,
      );

      expect(identities.resolveProfileIdentityId).toHaveBeenCalledWith(
        OWNER_ID,
      );
      const [firstSaveCall] = manager.save.mock.calls;
      if (!firstSaveCall) {
        throw new Error('expected a system pill to be saved');
      }
      const savedPill = firstSaveCall[0] as { senderIdentityId: string };
      // Asserts the stamped VALUE itself: a null here is exactly what
      // `CHK_messages_sender_identity` rejects.
      expect(savedPill.senderIdentityId).toBe(profileIdentityOf(OWNER_ID));
    });
  });

  describe('CW-06: createGroup resolves the creator identity only once', () => {
    it('reuses the reply-only guard resolve for the opening pill', async () => {
      profiles.find.mockResolvedValueOnce([
        { userId: MEMBER_ID, slug: 'newcomer' },
      ]);
      // The shared `manager.save` stub spreads its argument as an object,
      // which breaks the array round trip `createGroup` needs for the
      // (here, empty) created-invites array; this test scopes its own
      // array-aware stub to keep the shared default untouched.
      manager.save.mockImplementation((entity: unknown) =>
        Array.isArray(entity)
          ? Promise.resolve(entity)
          : Promise.resolve({
              id: 'pill-1',
              createdAt: new Date('2026-02-01T00:00:00.000Z'),
              ...(entity as object),
            }),
      );

      await service.createGroup(OWNER_ID, 'Book club', ['newcomer']);

      const ownerResolveCalls =
        identities.resolveProfileIdentityId.mock.calls.filter(
          ([userId]) => userId === OWNER_ID,
        );
      expect(ownerResolveCalls).toHaveLength(1);
      const [firstSaveCall] = manager.save.mock.calls.filter(
        (call) => (call[0] as { kind?: string }).kind === MessageKind.System,
      );
      if (!firstSaveCall) {
        throw new Error('expected the opening system pill to be saved');
      }
      const savedPill = firstSaveCall[0] as { senderIdentityId: string };
      expect(savedPill.senderIdentityId).toBe(profileIdentityOf(OWNER_ID));
    });
  });

  // F2 (C2): `conversation_participants.identity_id` is NOT NULL, so every
  // group seat carries its member's own profile identity. Read for the whole
  // batch at once; get-or-create only for a member with no identity row yet.
  describe('F2: group seats carry each member profile identity', () => {
    const STORED_IDENTITY_OF_MEMBER = 'stored-profile-identity-of-member';

    type SavedSeat = { userId: string; identityId?: string; role?: string };

    const savedSeats = (): SavedSeat[] =>
      manager.save.mock.calls
        .flatMap(([entity]: [unknown]): unknown[] =>
          Array.isArray(entity) ? (entity as unknown[]) : [entity],
        )
        .filter(
          (entity): entity is SavedSeat =>
            typeof entity === 'object' &&
            entity !== null &&
            'role' in entity &&
            'userId' in entity,
        );

    beforeEach(() => {
      // Array round trip for `createGroup`'s batched seat and invite saves.
      manager.save.mockImplementation((entity: unknown) =>
        Array.isArray(entity)
          ? Promise.resolve(entity)
          : Promise.resolve({
              id: 'pill-1',
              createdAt: new Date('2026-02-01T00:00:00.000Z'),
              ...(entity as object),
            }),
      );
      profiles.find.mockResolvedValue([
        { userId: MEMBER_ID, slug: 'newcomer' },
      ]);
    });

    it('createGroup seats the creator under their identity and each member under the stored one, in one read', async () => {
      manager.find.mockImplementation((entity: unknown) =>
        Promise.resolve(
          entity === Identity
            ? [{ id: STORED_IDENTITY_OF_MEMBER, userId: MEMBER_ID }]
            : [],
        ),
      );

      await service.createGroup(OWNER_ID, 'Book club', ['newcomer']);

      expect(savedSeats()).toEqual([
        expect.objectContaining({
          userId: OWNER_ID,
          identityId: profileIdentityOf(OWNER_ID),
        }),
        expect.objectContaining({
          userId: MEMBER_ID,
          identityId: STORED_IDENTITY_OF_MEMBER,
        }),
      ]);
      const identityReads = manager.find.mock.calls.filter(
        ([entity]) => entity === Identity,
      );
      expect(identityReads).toHaveLength(1);
      expect(identities.resolveProfileIdentityId).not.toHaveBeenCalledWith(
        MEMBER_ID,
      );
    });

    it('createGroup mints the identity of a member who has none yet', async () => {
      await service.createGroup(OWNER_ID, 'Book club', ['newcomer']);

      expect(savedSeats()).toContainEqual(
        expect.objectContaining({
          userId: MEMBER_ID,
          identityId: profileIdentityOf(MEMBER_ID),
        }),
      );
    });

    it('addMembers seats a new member under their profile identity', async () => {
      await service.addMembers(CONVERSATION_ID, OWNER_ID, ['newcomer']);

      expect(savedSeats()).toEqual([
        expect.objectContaining({
          userId: MEMBER_ID,
          identityId: profileIdentityOf(MEMBER_ID),
        }),
      ]);
    });
  });

  // ENG-707: the seat write is conditional on `left_at IS NULL`, so the loser
  // of a remove/remove or remove/leave race announces nothing and a voluntary
  // leave never turns into a removal.
  describe('ENG-707: removeMember and leaveGroup are idempotent under races', () => {
    const memberPillTypes = (): unknown[] =>
      (manager.save.mock.calls as [{ systemEvent?: { type?: string } }][])
        .map(([entity]) => entity.systemEvent?.type)
        .filter(Boolean);

    beforeEach(() => {
      participants.findOne.mockResolvedValue(
        participantRow({ userId: MEMBER_ID, role: ConversationRole.Member }),
      );
    });

    it('removes with a conditional update, then posts the pill and emits both events', async () => {
      await service.removeMember(CONVERSATION_ID, OWNER_ID, MEMBER_ID);

      expect(manager.update).toHaveBeenCalledWith(
        ConversationParticipant,
        { id: `p-${MEMBER_ID}`, leftAt: IsNull() },
        expect.objectContaining({
          leftAt: expect.any(Date),
          removedBy: OWNER_ID,
          removedAt: expect.any(Date),
        }),
      );
      expect(memberPillTypes()).toEqual(['member_removed']);
      expect(eventEmitter.emit).toHaveBeenCalledWith(CONVERSATION_CREATED, {
        conversationId: CONVERSATION_ID,
        memberUserIds: [MEMBER_ID],
      });
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        CONVERSATION_MEMBERSHIP_REVOKED,
        { conversationId: CONVERSATION_ID, userIds: [MEMBER_ID] },
      );
    });

    it('answers success and announces nothing when the seat was already left by the time the write ran', async () => {
      manager.update.mockResolvedValue({ affected: 0 });

      const result = await service.removeMember(
        CONVERSATION_ID,
        OWNER_ID,
        MEMBER_ID,
      );

      expect(result).toBeDefined();
      expect(manager.save).not.toHaveBeenCalled();
      expect(eventEmitter.emit).not.toHaveBeenCalled();
      expect(core.buildPostResult).not.toHaveBeenCalled();
    });

    // ENG-737: a remove that finds the seat already empty before the
    // transaction answers the same quiet success as the in-transaction path.
    it('answers the group quietly when the target already left before the remove, writing and announcing nothing', async () => {
      participants.findOne.mockResolvedValue(
        participantRow({
          userId: MEMBER_ID,
          role: ConversationRole.Member,
          leftAt: new Date('2026-12-01T10:00:00Z'),
        }),
      );

      const result = await service.removeMember(
        CONVERSATION_ID,
        OWNER_ID,
        MEMBER_ID,
      );

      expect(result).toBeDefined();
      expect(dataSource.transaction).not.toHaveBeenCalled();
      expect(manager.update).not.toHaveBeenCalled();
      expect(manager.save).not.toHaveBeenCalled();
      expect(eventEmitter.emit).not.toHaveBeenCalled();
      expect(core.buildPostResult).not.toHaveBeenCalled();
    });

    it('still answers 404 when the target never had a seat in the group', async () => {
      participants.findOne.mockResolvedValue(null);

      await expect(
        service.removeMember(CONVERSATION_ID, OWNER_ID, MEMBER_ID),
      ).rejects.toBeInstanceOf(NotFoundException);
      await expect(
        service.removeMember(CONVERSATION_ID, OWNER_ID, MEMBER_ID),
      ).rejects.toMatchObject({
        response: expect.objectContaining({
          code: GROUP_MEMBER_NOT_FOUND_CODE,
        }),
      });
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    it('leaves with a conditional update and posts one member_left pill', async () => {
      core.requireParticipant.mockResolvedValue(
        participantRow({ userId: MEMBER_ID, role: ConversationRole.Member }),
      );

      await expect(
        service.leaveGroup(CONVERSATION_ID, MEMBER_ID),
      ).resolves.toEqual({ ok: true });

      expect(manager.update).toHaveBeenCalledWith(
        ConversationParticipant,
        { id: `p-${MEMBER_ID}`, leftAt: IsNull() },
        { leftAt: expect.any(Date) },
      );
      expect(memberPillTypes()).toEqual(['member_left']);
    });

    it('answers success and announces nothing when a removal won the race against a leave', async () => {
      core.requireParticipant.mockResolvedValue(
        participantRow({ userId: MEMBER_ID, role: ConversationRole.Member }),
      );
      manager.update.mockResolvedValue({ affected: 0 });

      await expect(
        service.leaveGroup(CONVERSATION_ID, MEMBER_ID),
      ).resolves.toEqual({ ok: true });

      expect(manager.save).not.toHaveBeenCalled();
      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });
  });

  // ENG-748: every member management refusal carries its own reason code so
  // the frontend can name the cause.
  describe('ENG-748: member management refusals carry reason codes', () => {
    const refusalCodeOf = async (attempt: Promise<unknown>) => {
      const refusal: unknown = await attempt.then(
        () => null,
        (error: unknown) => error,
      );
      return (refusal as { response?: { code?: string } } | null)?.response
        ?.code;
    };

    it('refuses removing yourself with GROUP_REMOVE_SELF', async () => {
      expect(
        await refusalCodeOf(
          service.removeMember(CONVERSATION_ID, OWNER_ID, OWNER_ID),
        ),
      ).toBe(GROUP_REMOVE_SELF_CODE);
    });

    it('refuses removing the owner with GROUP_OWNER_NOT_REMOVABLE', async () => {
      core.requireParticipant.mockResolvedValue(
        participantRow({ userId: ADMIN_ID, role: ConversationRole.Admin }),
      );
      participants.findOne.mockResolvedValue(
        participantRow({ userId: OWNER_ID, role: ConversationRole.Owner }),
      );

      expect(
        await refusalCodeOf(
          service.removeMember(CONVERSATION_ID, ADMIN_ID, OWNER_ID),
        ),
      ).toBe(GROUP_OWNER_NOT_REMOVABLE_CODE);
    });

    it('refuses an admin removing another admin with GROUP_ADMIN_REMOVAL_NEEDS_OWNER', async () => {
      const OTHER_ADMIN_ID = '10000000-0000-4000-8000-000000000004';
      core.requireParticipant.mockResolvedValue(
        participantRow({ userId: ADMIN_ID, role: ConversationRole.Admin }),
      );
      participants.findOne.mockResolvedValue(
        participantRow({
          userId: OTHER_ADMIN_ID,
          role: ConversationRole.Admin,
        }),
      );

      expect(
        await refusalCodeOf(
          service.removeMember(CONVERSATION_ID, ADMIN_ID, OTHER_ADMIN_ID),
        ),
      ).toBe(GROUP_ADMIN_REMOVAL_NEEDS_OWNER_CODE);
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    it('refuses changing your own role with GROUP_ROLE_SELF', async () => {
      expect(
        await refusalCodeOf(
          service.changeMemberRole(
            CONVERSATION_ID,
            OWNER_ID,
            OWNER_ID,
            ConversationRole.Admin,
          ),
        ),
      ).toBe(GROUP_ROLE_SELF_CODE);
    });

    it('refuses a role change for a member who left with GROUP_MEMBER_NOT_FOUND', async () => {
      participants.findOne.mockResolvedValue(
        participantRow({
          userId: MEMBER_ID,
          leftAt: new Date('2026-12-01T10:00:00Z'),
        }),
      );

      expect(
        await refusalCodeOf(
          service.changeMemberRole(
            CONVERSATION_ID,
            OWNER_ID,
            MEMBER_ID,
            ConversationRole.Admin,
          ),
        ),
      ).toBe(GROUP_MEMBER_NOT_FOUND_CODE);
    });

    it('refuses changing the owner role with GROUP_OWNER_ROLE_LOCKED', async () => {
      participants.findOne.mockResolvedValue(
        participantRow({ userId: ADMIN_ID, role: ConversationRole.Owner }),
      );

      expect(
        await refusalCodeOf(
          service.changeMemberRole(
            CONVERSATION_ID,
            OWNER_ID,
            ADMIN_ID,
            ConversationRole.Member,
          ),
        ),
      ).toBe(GROUP_OWNER_ROLE_LOCKED_CODE);
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    it('refuses an owner transfer to someone without a seat with GROUP_MEMBER_NOT_FOUND', async () => {
      participants.findOne.mockResolvedValue(null);

      expect(
        await refusalCodeOf(
          service.transferOwnership(CONVERSATION_ID, OWNER_ID, MEMBER_ID),
        ),
      ).toBe(GROUP_MEMBER_NOT_FOUND_CODE);
    });
  });

  // ENG-754: the remaining group refusals carry a reason code too, so the
  // frontend names the cause for each.
  describe('ENG-754: group refusals carry reason codes', () => {
    const refusalCodeOf = async (attempt: Promise<unknown>) => {
      const refusal: unknown = await attempt.then(
        () => null,
        (error: unknown) => error,
      );
      return (refusal as { response?: { code?: string } } | null)?.response
        ?.code;
    };
    const UNCONNECTED_ID = '10000000-0000-4000-8000-000000000005';

    it('refuses handing the group to its own owner with GROUP_TRANSFER_SELF', async () => {
      expect(
        await refusalCodeOf(
          service.transferOwnership(CONVERSATION_ID, OWNER_ID, OWNER_ID),
        ),
      ).toBe(GROUP_TRANSFER_SELF_CODE);
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    it('refuses a member who left with GROUP_MEMBERSHIP_ENDED', async () => {
      core.requireParticipant.mockResolvedValue(
        participantRow({
          userId: ADMIN_ID,
          role: ConversationRole.Admin,
          leftAt: new Date('2026-12-01T10:00:00Z'),
        }),
      );

      expect(
        await refusalCodeOf(
          service.addMembers(CONVERSATION_ID, ADMIN_ID, ['someone']),
        ),
      ).toBe(GROUP_MEMBERSHIP_ENDED_CODE);
    });

    it('refuses an admin on an owner only action with GROUP_OWNER_REQUIRED', async () => {
      core.requireParticipant.mockResolvedValue(
        participantRow({ userId: ADMIN_ID, role: ConversationRole.Admin }),
      );

      expect(
        await refusalCodeOf(
          service.transferOwnership(CONVERSATION_ID, ADMIN_ID, MEMBER_ID),
        ),
      ).toBe(GROUP_OWNER_REQUIRED_CODE);
    });

    it('refuses a plain member on an admin action with GROUP_ROLE_REQUIRED', async () => {
      core.requireParticipant.mockResolvedValue(
        participantRow({ userId: MEMBER_ID, role: ConversationRole.Member }),
      );

      expect(
        await refusalCodeOf(
          service.addMembers(CONVERSATION_ID, MEMBER_ID, ['someone']),
        ),
      ).toBe(GROUP_ROLE_REQUIRED_CODE);
      expect(profiles.find).not.toHaveBeenCalled();
    });

    it('refuses group routes on a direct thread with NOT_GROUP_CONVERSATION', async () => {
      conversations.findOne.mockResolvedValue({
        ...activeGroup(),
        kind: ConversationKind.Direct,
      });

      expect(
        await refusalCodeOf(
          service.addMembers(CONVERSATION_ID, OWNER_ID, ['someone']),
        ),
      ).toBe(NOT_GROUP_CONVERSATION_CODE);
      expect(
        await refusalCodeOf(service.leaveGroup(CONVERSATION_ID, OWNER_ID)),
      ).toBe(NOT_GROUP_CONVERSATION_CODE);
    });

    it('refuses a blank group name with GROUP_NAME_REQUIRED', async () => {
      expect(
        await refusalCodeOf(service.createGroup(OWNER_ID, '   ', ['someone'])),
      ).toBe(GROUP_NAME_REQUIRED_CODE);
      expect(
        await refusalCodeOf(
          service.updateGroup(CONVERSATION_ID, OWNER_ID, { title: '  ' }),
        ),
      ).toBe(GROUP_NAME_REQUIRED_CODE);
    });

    it('refuses a create or add naming nobody with GROUP_MEMBERS_REQUIRED', async () => {
      expect(
        await refusalCodeOf(service.createGroup(OWNER_ID, 'Book club', [' '])),
      ).toBe(GROUP_MEMBERS_REQUIRED_CODE);
      expect(
        await refusalCodeOf(service.addMembers(CONVERSATION_ID, OWNER_ID, [])),
      ).toBe(GROUP_MEMBERS_REQUIRED_CODE);
    });

    it('refuses a handle that matches no member with GROUP_CANDIDATE_NOT_FOUND', async () => {
      profiles.find.mockResolvedValueOnce([]);

      expect(
        await refusalCodeOf(
          service.addMembers(CONVERSATION_ID, OWNER_ID, ['nobody-here']),
        ),
      ).toBe(GROUP_CANDIDATE_NOT_FOUND_CODE);
    });

    it('refuses an add where everyone is already seated with GROUP_NO_NEW_MEMBERS', async () => {
      participants.find.mockResolvedValueOnce([
        participantRow({ userId: OWNER_ID, role: ConversationRole.Owner }),
        participantRow({ userId: MEMBER_ID }),
      ]);
      profiles.find.mockResolvedValueOnce([
        { userId: MEMBER_ID, slug: 'already-here' },
      ]);

      expect(
        await refusalCodeOf(
          service.addMembers(CONVERSATION_ID, OWNER_ID, ['already-here']),
        ),
      ).toBe(GROUP_NO_NEW_MEMBERS_CODE);
    });

    it('refuses adding someone outside the adder connections with GROUP_ADD_NOT_CONNECTED', async () => {
      profiles.find.mockResolvedValueOnce([
        { userId: UNCONNECTED_ID, slug: 'stranger' },
      ]);

      expect(
        await refusalCodeOf(
          service.addMembers(CONVERSATION_ID, OWNER_ID, ['stranger']),
        ),
      ).toBe(GROUP_ADD_NOT_CONNECTED_CODE);
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    it('refuses a role other than admin or member with GROUP_ROLE_INVALID', async () => {
      expect(
        await refusalCodeOf(
          service.changeMemberRole(
            CONVERSATION_ID,
            OWNER_ID,
            MEMBER_ID,
            ConversationRole.Owner,
          ),
        ),
      ).toBe(GROUP_ROLE_INVALID_CODE);
    });
  });

  describe('requireGroupRole: GROUP_DISSOLVED refuses every write past it', () => {
    it('refuses addMembers on a dissolved group', async () => {
      conversations.findOne.mockResolvedValue({
        ...activeGroup(),
        dissolvedAt: new Date('2026-03-01T00:00:00.000Z'),
      });
      await expect(
        service.addMembers(CONVERSATION_ID, OWNER_ID, ['someone']),
      ).rejects.toMatchObject({
        response: expect.objectContaining({ code: GROUP_DISSOLVED_CODE }),
      });
    });
  });

  // Item 1 (a targeted `conversations.update`, never a full-row `save()` of
  // the `convo` `requireGroupRole` loaded at the top of the request) and
  // item 10 (each pill is best effort, so one failing never 500s an
  // already-committed PATCH or skips the other changed fields' pills).
  describe('updateGroup: targeted update + best-effort pills', () => {
    it('writes only the changed fields via conversations.update, never conversations.save', async () => {
      conversations.findOne.mockResolvedValue(activeGroup());

      await service.updateGroup(CONVERSATION_ID, OWNER_ID, {
        title: 'New name',
      });

      expect(conversations.update).toHaveBeenCalledWith(
        { id: CONVERSATION_ID },
        { title: 'New name' },
      );
      expect(conversations.save).not.toHaveBeenCalled();
    });

    it('only includes the fields that actually changed', async () => {
      conversations.findOne.mockResolvedValue(activeGroup());

      await service.updateGroup(CONVERSATION_ID, OWNER_ID, {
        title: 'New name',
        description: 'New description',
      });

      expect(conversations.update).toHaveBeenCalledWith(
        { id: CONVERSATION_ID },
        { title: 'New name', description: 'New description' },
      );
    });

    it('posts the remaining pills even when one pill fails (best effort)', async () => {
      conversations.findOne.mockResolvedValue(activeGroup());
      let saveCalls = 0;
      manager.save.mockImplementation((entity: unknown) => {
        saveCalls += 1;
        const record = entity as { systemEvent?: { type?: string } };
        if (record.systemEvent?.type === 'group_renamed') {
          return Promise.reject(new Error('boom'));
        }
        return Promise.resolve({
          id: `pill-${saveCalls}`,
          createdAt: new Date('2026-02-01T00:00:00.000Z'),
          ...record,
        });
      });

      // Must not throw: the row write already committed, and a pill
      // failure for `group_renamed` must not stop `group_photo_changed`'s
      // own pill or 500 the PATCH.
      await expect(
        service.updateGroup(CONVERSATION_ID, OWNER_ID, {
          title: 'New name',
          avatarUrl: 'group-avatars/x/y.jpg',
        }),
      ).resolves.toBeDefined();

      const savedTypes = manager.save.mock.calls
        .map(
          ([entity]) =>
            (entity as { systemEvent?: { type?: string } }).systemEvent?.type,
        )
        .filter(Boolean);
      expect(savedTypes).toContain('group_photo_changed');
    });

    it('fans a group refresh to active members on a description change', async () => {
      conversations.findOne.mockResolvedValue(activeGroup());

      await service.updateGroup(CONVERSATION_ID, OWNER_ID, {
        description: 'New description',
      });

      expect(eventEmitter.emit).toHaveBeenCalledWith(CONVERSATION_CREATED, {
        conversationId: CONVERSATION_ID,
        memberUserIds: [OWNER_ID],
      });
    });

    it('fans no group refresh for a rename alone (the pill carries the title)', async () => {
      conversations.findOne.mockResolvedValue(activeGroup());

      await service.updateGroup(CONVERSATION_ID, OWNER_ID, {
        title: 'New name',
      });

      expect(eventEmitter.emit).not.toHaveBeenCalledWith(
        CONVERSATION_CREATED,
        expect.anything(),
      );
    });
  });

  // Item 7: two concurrent rotations can both commit, and only the LAST
  // write is actually live; the response must reflect what is really
  // persisted, not the token this particular call generated.
  describe('createOrRotateInviteLink: returns the persisted token', () => {
    it('returns the re-read persisted token, not the one this call generated', async () => {
      // First read: `requireGroupRole`'s own role-gate load. Second read:
      // the POST-update re-read this fix adds, simulating a concurrent
      // rotation that won the race and left a DIFFERENT token live.
      conversations.findOne
        .mockResolvedValueOnce(activeGroup())
        .mockResolvedValueOnce({
          ...activeGroup(),
          inviteToken: 'the-actually-persisted-token',
        });

      const result = await service.createOrRotateInviteLink(
        CONVERSATION_ID,
        OWNER_ID,
      );

      expect(result).toEqual({
        inviteToken: 'the-actually-persisted-token',
        inviteTokenExpiresAt: expect.any(String),
        // PRD-400 (use cap): an unlimited link reports no cap and no count.
        inviteTokenMaxUses: null,
        inviteTokenUsesLeft: null,
      });
    });
  });

  // PRD-400 (owner decision 2026-09-29): history from join, links for 7 days.
  describe('PRD-400: join history floor and invite link expiry', () => {
    const JOIN_FLOOR = new Date('2026-01-31T23:59:59.999Z');

    type SavedSeat = {
      userId: string;
      role?: string;
      clearedAt?: Date | null;
      historyFloorAt?: Date | null;
    };

    const savedSeats = (): SavedSeat[] =>
      manager.save.mock.calls
        .flatMap(([entity]: [unknown]): unknown[] =>
          Array.isArray(entity) ? (entity as unknown[]) : [entity],
        )
        .filter(
          (entity): entity is SavedSeat =>
            typeof entity === 'object' &&
            entity !== null &&
            'role' in entity &&
            'userId' in entity,
        );

    beforeEach(() => {
      manager.save.mockImplementation((entity: unknown) =>
        Array.isArray(entity)
          ? Promise.resolve(entity)
          : Promise.resolve({
              id: 'pill-1',
              createdAt: new Date('2026-02-01T00:00:00.000Z'),
              ...(entity as object),
            }),
      );
      profiles.find.mockResolvedValue([
        { userId: MEMBER_ID, slug: 'newcomer' },
      ]);
    });

    it('addMembers floors a brand-new seat at its join in clearedAt and historyFloorAt', async () => {
      await service.addMembers(CONVERSATION_ID, OWNER_ID, ['newcomer']);

      expect(manager.query).toHaveBeenCalledTimes(1);
      expect(savedSeats()).toEqual([
        expect.objectContaining({
          userId: MEMBER_ID,
          clearedAt: JOIN_FLOOR,
          historyFloorAt: JOIN_FLOOR,
        }),
      ]);
    });

    // SEC-25 fix round 1: a member seated a second time keeps the first
    // absence hidden, so the seat load carries the gap columns. `addMembers`
    // sends a member with a prior row to an invite (PRD-353), so the revive
    // branch of `seatMembersInTransaction` runs through the Go together seat
    // path, which this test drives.
    it('addMatchedMembers raises the clear point past an earlier gap for a member seated a second time', async () => {
      const firstGapStartedAt = new Date('2026-01-05T00:00:00.000Z');
      const firstGapEndedAt = new Date('2026-01-10T00:00:00.000Z');
      const leftAgainAt = new Date('2026-01-20T00:00:00.000Z');
      conversations.findOne.mockResolvedValue({
        ...activeGroup(),
        eventMatchGroupId: 'match-group-1',
      });
      participants.find.mockResolvedValue([
        participantRow({
          userId: MEMBER_ID,
          leftAt: leftAgainAt,
          absenceStartedAt: firstGapStartedAt,
          absenceEndedAt: firstGapEndedAt,
        }),
      ]);

      await service.addMatchedMembers(CONVERSATION_ID, OWNER_ID, [MEMBER_ID]);

      expect(participants.find).toHaveBeenCalledWith(
        expect.objectContaining({
          select: {
            id: true,
            userId: true,
            leftAt: true,
            clearedAt: true,
            absenceStartedAt: true,
            absenceEndedAt: true,
            role: true,
          },
        }),
      );
      expect(manager.update).toHaveBeenCalledWith(
        ConversationParticipant,
        { id: `p-${MEMBER_ID}` },
        expect.objectContaining({
          clearedAt: firstGapEndedAt,
          absenceStartedAt: leftAgainAt,
          absenceEndedAt: JOIN_FLOOR,
          leftAt: null,
        }),
      );
    });

    it('addMembers reads the floor inside the seating transaction, before the member_added pill is written', async () => {
      await service.addMembers(CONVERSATION_ID, OWNER_ID, ['newcomer']);

      const pillSaveIndex = manager.save.mock.calls.findIndex(
        ([entity]) =>
          (entity as { kind?: MessageKind }).kind === MessageKind.System,
      );
      expect(pillSaveIndex).toBeGreaterThanOrEqual(0);
      expect(manager.query.mock.invocationCallOrder[0]).toBeLessThan(
        manager.save.mock.invocationCallOrder[pillSaveIndex]!,
      );
    });

    it('createGroup seats the creator and every founding member with no floor', async () => {
      await service.createGroup(OWNER_ID, 'Book club', ['newcomer']);

      expect(manager.query).not.toHaveBeenCalled();
      for (const seat of savedSeats()) {
        expect(seat.clearedAt).toBeUndefined();
        expect(seat.historyFloorAt).toBeUndefined();
      }
    });

    it('createOrRotateInviteLink writes a 7-day expiry together with the token', async () => {
      const before = Date.now();

      const result = await service.createOrRotateInviteLink(
        CONVERSATION_ID,
        OWNER_ID,
      );

      const [, written] = conversations.update.mock.calls[0] as [
        unknown,
        { inviteToken: string; inviteTokenExpiresAt: Date },
      ];
      const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
      expect(written.inviteToken).toEqual(expect.any(String));
      expect(written.inviteTokenExpiresAt.getTime()).toBeGreaterThanOrEqual(
        before + sevenDaysMs,
      );
      expect(written.inviteTokenExpiresAt.getTime()).toBeLessThanOrEqual(
        Date.now() + sevenDaysMs,
      );
      expect(result.inviteTokenExpiresAt).toBe(
        written.inviteTokenExpiresAt.toISOString(),
      );
    });

    // PRD-400 (use cap): the cap is chosen at create or reset time.
    it('createOrRotateInviteLink writes the use cap and resets the use count with the token', async () => {
      conversations.findOne
        .mockResolvedValueOnce(activeGroup())
        .mockResolvedValueOnce({
          ...activeGroup(),
          inviteToken: 'fresh-token',
          inviteTokenExpiresAt: new Date(Date.now() + 1000),
          inviteTokenMaxUses: 5,
          inviteTokenUseCount: 0,
        });

      const result = await service.createOrRotateInviteLink(
        CONVERSATION_ID,
        OWNER_ID,
        5,
      );

      expect(conversations.update).toHaveBeenCalledWith(
        { id: CONVERSATION_ID },
        expect.objectContaining({
          inviteToken: expect.any(String),
          inviteTokenMaxUses: 5,
          inviteTokenUseCount: 0,
        }),
      );
      expect(result).toMatchObject({
        inviteToken: 'fresh-token',
        inviteTokenMaxUses: 5,
        inviteTokenUsesLeft: 5,
      });
    });

    it('createOrRotateInviteLink with no cap writes an unlimited link and still resets the count', async () => {
      await service.createOrRotateInviteLink(CONVERSATION_ID, OWNER_ID);

      expect(conversations.update).toHaveBeenCalledWith(
        { id: CONVERSATION_ID },
        expect.objectContaining({
          inviteTokenMaxUses: null,
          inviteTokenUseCount: 0,
        }),
      );
    });

    it('disableInviteLink clears the expiry together with the token', async () => {
      await service.disableInviteLink(CONVERSATION_ID, OWNER_ID);

      expect(conversations.update).toHaveBeenCalledWith(
        { id: CONVERSATION_ID },
        { inviteToken: null, inviteTokenExpiresAt: null },
      );
    });
  });
});
