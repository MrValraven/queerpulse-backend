import { MentionNotificationService } from './mention-notification.service';
import { NotificationType } from '../notifications/entities/notification.entity';
import type { NotificationsService } from '../notifications/notifications.service';
import { RosterRole } from '../communities/entities/community-member.entity';
import { AccessTier } from '../communities/entities/community.entity';
import { MemberLookup } from '../common/member-ref';
import { FindOperator, IsNull } from 'typeorm';
import type { ContentModerationState } from '../content-moderation/content-moderation.service';
import { ListingStatus } from '../listings/entities/listing.entity';

// Minimal fake repositories; only the paths exercised below are stubbed.
// Member-slug resolution goes through `MemberLookup` (constructed fresh
// inside the service from the injected `profiles` repo), so — mirroring
// `forum-posts.service.spec.ts` — it's spied on directly rather than
// reimplementing its query-builder chain here.
function build() {
  const profiles = {} as never;
  const communities = {
    find: jest.fn().mockResolvedValue([]),
    findOne: jest.fn().mockResolvedValue(null),
  };
  const members = { find: jest.fn().mockResolvedValue([]) };
  const listings = {
    findOne: jest.fn(),
    find: jest.fn().mockResolvedValue([]),
  };
  const events = { findOne: jest.fn() };
  const threads = { findOne: jest.fn() };
  // A `message`-source mention is restricted to the conversation's own
  // participants, so the fan-out reads this repo. Default: nobody is a
  // participant, which is the fail-closed shape the service relies on.
  //
  // `dropExcludedMailboxSeats` (Task 13f, renamed by Tasks 14a and 14)
  // reads the same repo through its own `createQueryBuilder` chain,
  // composing `seatExcludedFromMailboxPredicate`.
  // Default: `getRawMany` resolves empty, i.e. nobody is excluded by a
  // block, the shape every pre-13f test below relies on: each of those
  // exercises `.find()`'s participant restriction alone.
  const participantQueryBuilder = {
    select: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    getRawMany: jest.fn().mockResolvedValue([]),
  };
  const conversationParticipants = {
    find: jest.fn().mockResolvedValue([]),
    createQueryBuilder: jest.fn(() => participantQueryBuilder),
  };
  const notifications = {
    // Resolves to the ids it actually notified (the real signature returns
    // `Promise<string[]>`; `notify` reads that array). A stub resolving to
    // `undefined` throws inside the loop and silently swallows every
    // remaining mention group. Typed against the real method signature so
    // `.mock.calls[0]` comes back as the real 4-tuple, not a 1-tuple.
    createForRecipients: jest.fn<
      Promise<string[]>,
      Parameters<NotificationsService['createForRecipients']>
    >((userIds) => Promise.resolve(userIds)),
  };
  const userIdsForSlugs = jest
    .spyOn(MemberLookup.prototype, 'userIdsForSlugs')
    .mockResolvedValue(new Map());

  // A forum fan-out reads platform staff roles and author blocks; default
  // nobody is staff and nobody is blocked.
  const users = { find: jest.fn().mockResolvedValue([]) };
  const blockFilter = {
    blockedUserIds: jest.fn().mockResolvedValue(new Set<string>()),
  };
  // A community fan-out reads the community's takedown state; default
  // visible, so the community-source cases below keep their own audience.
  const contentModeration = {
    stateFor: jest.fn().mockResolvedValue({ hidden: false, removed: false }),
    // A business fan-out reads the listing takedown across its subject types;
    // default no takedown on any slug.
    statesForAnyType: jest
      .fn()
      .mockResolvedValue(new Map<string, ContentModerationState>()),
  };

  const service = new MentionNotificationService(
    profiles,
    communities as never,
    members as never,
    listings as never,
    events as never,
    threads as never,
    conversationParticipants as never,
    users as never,
    notifications as never,
    blockFilter as never,
    contentModeration as never,
    {} as never,
  );

  return {
    service,
    conversationParticipants,
    participantQueryBuilder,
    communities,
    members,
    listings,
    events,
    threads,
    notifications,
    userIdsForSlugs,
    contentModeration,
  };
}

// A global post: a `community` source with no `communitySlug`, which every
// member reads. A payload with no source at all fails closed (U10), so the
// fan-out tests below name the one open source explicitly.
const payloadBase = { source: 'community', postId: 'post-1' };

describe('MentionNotificationService.notify', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('member mention notifies exactly that one recipient', async () => {
    const { service, notifications, userIdsForSlugs } = build();
    userIdsForSlugs.mockResolvedValue(new Map([['alice', 'user-alice']]));

    await service.notify('hey @alice check this', 'author-1', payloadBase);

    expect(notifications.createForRecipients).toHaveBeenCalledTimes(1);
    expect(notifications.createForRecipients).toHaveBeenCalledWith(
      ['user-alice'],
      NotificationType.Mention,
      { ...payloadBase, entityKind: 'member', entityRef: 'alice' },
      'author-1',
    );
  });

  it('community mention notifies the owner and every mod', async () => {
    const { service, communities, members, notifications } = build();
    communities.find.mockResolvedValue([
      {
        id: 'community-1',
        slug: 'pride',
        ownerId: 'owner-1',
      },
    ]);
    members.find.mockResolvedValue([
      { communityId: 'community-1', userId: 'owner-1', role: RosterRole.Owner },
      { communityId: 'community-1', userId: 'mod-1', role: RosterRole.Mod },
    ]);

    await service.notify('shoutout to c/pride', 'author-1', payloadBase);

    expect(notifications.createForRecipients).toHaveBeenCalledTimes(1);
    // The call count assertion above guarantees this call happened.
    const [recipients, type, payload, actorId] =
      notifications.createForRecipients.mock.calls[0]!;
    expect(new Set(recipients)).toEqual(new Set(['owner-1', 'mod-1']));
    expect(type).toBe(NotificationType.Mention);
    expect(payload).toEqual({
      ...payloadBase,
      entityKind: 'community',
      entityRef: 'pride',
    });
    expect(actorId).toBe('author-1');
  });

  it('community mention notifies a co-owner as part of the staff', async () => {
    const { service, communities, members, notifications } = build();
    communities.find.mockResolvedValue([
      {
        id: 'community-1',
        slug: 'pride',
        ownerId: 'owner-1',
      },
    ]);
    members.find.mockResolvedValue([
      {
        communityId: 'community-1',
        userId: 'co-owner-1',
        role: RosterRole.CoOwner,
      },
    ]);

    await service.notify('shoutout to c/pride', 'author-1', payloadBase);

    const [memberQuery] = members.find.mock.calls[0] as [
      { where: { role: FindOperator<RosterRole[]> } },
    ];
    expect(memberQuery.where.role.value).toEqual(
      expect.arrayContaining([RosterRole.CoOwner]),
    );
    const [recipients] = notifications.createForRecipients.mock.calls[0]!;
    expect(new Set(recipients)).toEqual(new Set(['owner-1', 'co-owner-1']));
  });

  // R3-07 neighbour (F3 handoff): a business mention notifies the listing's
  // owner only when the mention renders as a resolved name.
  describe('business mention', () => {
    it('notifies the owner of a live, shown listing and reads only live, shown rows', async () => {
      const { service, listings, notifications } = build();
      listings.find.mockResolvedValue([
        { slug: 'corner-cafe', ownerId: 'owner-9' },
      ]);

      await service.notify('thanks b/corner-cafe', 'author-1', payloadBase);

      expect(listings.find).toHaveBeenCalledWith({
        where: expect.objectContaining({
          status: ListingStatus.Live,
          isHiddenByOwner: false,
        }) as unknown,
      });
      expect(notifications.createForRecipients).toHaveBeenCalledWith(
        ['owner-9'],
        NotificationType.Mention,
        { ...payloadBase, entityKind: 'business', entityRef: 'corner-cafe' },
        'author-1',
      );
    });

    it('notifies nobody when the listing is paused or in review (the read returns no row)', async () => {
      const { service, listings, notifications } = build();
      listings.find.mockResolvedValue([]);

      await service.notify('thanks b/paused-shop', 'author-1', payloadBase);

      // The mock returns no row either way, so the read's own filter is what
      // keeps a paused or in-review listing out: it must ask for live, shown
      // rows only.
      expect(listings.find).toHaveBeenCalledWith({
        where: expect.objectContaining({
          status: ListingStatus.Live,
          isHiddenByOwner: false,
        }) as unknown,
      });
      expect(notifications.createForRecipients).not.toHaveBeenCalled();
    });

    it('notifies nobody when the listing is taken down', async () => {
      const { service, listings, notifications, contentModeration } = build();
      listings.find.mockResolvedValue([
        { slug: 'taken-down-shop', ownerId: 'owner-9' },
      ]);
      contentModeration.statesForAnyType.mockResolvedValue(
        new Map<string, ContentModerationState>([
          ['taken-down-shop', { hidden: true, removed: false }],
        ]),
      );

      await service.notify('thanks b/taken-down-shop', 'author-1', payloadBase);

      expect(notifications.createForRecipients).not.toHaveBeenCalled();
    });
  });

  it('never notifies the author, even when the author is mentioned', async () => {
    const { service, notifications, userIdsForSlugs } = build();
    userIdsForSlugs.mockResolvedValue(new Map([['author-slug', 'author-1']]));

    await service.notify(
      '@author-slug replying to myself',
      'author-1',
      payloadBase,
    );

    expect(notifications.createForRecipients).not.toHaveBeenCalled();
  });

  it('a member mentioned by @slug who is also a community owner is notified once (member priority)', async () => {
    const { service, communities, members, notifications, userIdsForSlugs } =
      build();
    userIdsForSlugs.mockResolvedValue(new Map([['sameuser', 'user-x']]));
    communities.find.mockResolvedValue([
      {
        id: 'community-2',
        slug: 'samecommunity',
        ownerId: 'user-x',
      },
    ]);
    members.find.mockResolvedValue([]);

    await service.notify(
      '@sameuser also owns c/samecommunity',
      'author-1',
      payloadBase,
    );

    expect(notifications.createForRecipients).toHaveBeenCalledTimes(1);
    // The call count assertion above guarantees this call happened.
    const [recipients, , payload] =
      notifications.createForRecipients.mock.calls[0]!;
    expect(recipients).toEqual(['user-x']);
    expect(payload).toMatchObject({ entityKind: 'member' });
  });

  it('skips an unresolvable slug (repo returns null) without notifying', async () => {
    const { service, communities, notifications } = build();
    communities.find.mockResolvedValue([]);

    await service.notify(
      'c/doesnotexist has vanished',
      'author-1',
      payloadBase,
    );

    expect(notifications.createForRecipients).not.toHaveBeenCalled();
  });

  it('restricts an @-member mention inside a NON-public community to its roster (excerpt must not leak — H3)', async () => {
    const { service, communities, members, notifications, userIdsForSlugs } =
      build();
    userIdsForSlugs.mockResolvedValue(
      new Map([
        ['insider', 'user-insider'],
        ['outsider', 'user-outsider'],
      ]),
    );
    communities.findOne.mockResolvedValue({
      id: 'community-1',
      slug: 'private-support',
      accessTier: AccessTier.Private,
    });
    // Only the insider holds a roster row in the private community; the
    // service's `members.find` (an `In(candidateUserIds)` lookup) returns just
    // them, so the outsider is dropped before any notification is created.
    members.find.mockResolvedValue([
      { communityId: 'community-1', userId: 'user-insider' },
    ]);

    await service.notify('@insider @outsider look here', 'author-1', {
      source: 'community',
      communitySlug: 'private-support',
      postId: 'post-1',
      excerpt: 'a private thing said inside a private community',
    });

    const notifiedRecipients =
      notifications.createForRecipients.mock.calls.flatMap((call) => call[0]);
    expect(notifiedRecipients).toEqual(['user-insider']);
    expect(notifiedRecipients).not.toContain('user-outsider');
  });

  it("restricts an @-member mention inside a DM to that conversation's participants", async () => {
    const {
      service,
      conversationParticipants,
      notifications,
      userIdsForSlugs,
    } = build();
    userIdsForSlugs.mockResolvedValue(
      new Map([
        ['insider', 'user-insider'],
        ['outsider', 'user-outsider'],
      ]),
    );
    // Only the insider is in the room. A DM is the most private space on the
    // platform: notifying the outsider would disclose that a private
    // conversation exists and names them, and would persist a 140-char
    // excerpt of someone else's private message.
    conversationParticipants.find.mockResolvedValue([
      { userId: 'user-insider' },
    ]);

    await service.notify('@insider @outsider look here', 'author-1', {
      source: 'message',
      conversationId: 'conversation-1',
      messageId: 'message-1',
      excerpt: 'something said inside a private thread',
    });

    const notifiedRecipients =
      notifications.createForRecipients.mock.calls.flatMap((call) => call[0]);
    expect(notifiedRecipients).toEqual(['user-insider']);
    expect(notifiedRecipients).not.toContain('user-outsider');
  });

  it('ENG-236: restricts a message-source mention query to participants with leftAt IS NULL, so a member who left or was removed is never a candidate recipient', async () => {
    const { service, conversationParticipants, userIdsForSlugs } = build();
    userIdsForSlugs.mockResolvedValue(new Map([['insider', 'user-insider']]));
    // The fake repo ignores its `where` argument and always resolves this
    // fixture, so the only way to prove the leftAt filter is actually sent is
    // to assert on the call arguments themselves, not on who got notified.
    conversationParticipants.find.mockResolvedValue([
      { userId: 'user-insider' },
    ]);

    await service.notify('@insider look here', 'author-1', {
      source: 'message',
      conversationId: 'conversation-1',
      messageId: 'message-1',
      excerpt: 'something said inside a thread',
    });

    expect(conversationParticipants.find).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ leftAt: IsNull() }),
      }),
    );
  });

  it('Task 13f: a staff member blocked either way with the customer receives no mention notification, even though their participant row is still live', async () => {
    const {
      service,
      conversationParticipants,
      participantQueryBuilder,
      notifications,
      userIdsForSlugs,
    } = build();
    userIdsForSlugs.mockResolvedValue(
      new Map([['blockedstaff', 'user-blocked-staff']]),
    );
    // The staff member left no seat (`leftAt` is still null). A block does
    // not remove their participant row, only their own access.
    conversationParticipants.find.mockResolvedValue([
      { userId: 'user-blocked-staff' },
    ]);
    // The block-aware query reports this seat as excluded.
    participantQueryBuilder.getRawMany.mockResolvedValue([
      { userId: 'user-blocked-staff' },
    ]);

    await service.notify('@blockedstaff look at this', 'author-1', {
      source: 'message',
      conversationId: 'conversation-1',
      messageId: 'message-1',
      excerpt: 'a business mailbox reply',
    });

    expect(notifications.createForRecipients).not.toHaveBeenCalled();
  });

  it('Task 13f: an unblocked colleague in the same mailbox thread still receives the mention notification', async () => {
    const {
      service,
      conversationParticipants,
      participantQueryBuilder,
      notifications,
      userIdsForSlugs,
    } = build();
    userIdsForSlugs.mockResolvedValue(
      new Map([['colleague', 'user-colleague']]),
    );
    conversationParticipants.find.mockResolvedValue([
      { userId: 'user-colleague' },
    ]);
    // Nobody excluded by a block.
    participantQueryBuilder.getRawMany.mockResolvedValue([]);

    await service.notify('@colleague look at this', 'author-1', {
      source: 'message',
      conversationId: 'conversation-1',
      messageId: 'message-1',
      excerpt: 'a business mailbox reply',
    });

    const notifiedRecipients =
      notifications.createForRecipients.mock.calls.flatMap((call) => call[0]);
    expect(notifiedRecipients).toEqual(['user-colleague']);
  });

  it("Task 13f: composes blockedStaffSeatPredicate's EXISTS clause into the block-aware participant query", async () => {
    const {
      service,
      conversationParticipants,
      participantQueryBuilder,
      userIdsForSlugs,
    } = build();
    userIdsForSlugs.mockResolvedValue(new Map([['someone', 'user-someone']]));
    conversationParticipants.find.mockResolvedValue([
      { userId: 'user-someone' },
    ]);

    await service.notify('@someone look at this', 'author-1', {
      source: 'message',
      conversationId: 'conversation-1',
      messageId: 'message-1',
      excerpt: 'a business mailbox reply',
    });

    const andWhereClauses = participantQueryBuilder.andWhere.mock.calls.map(
      (call: unknown[]) => call[0] as string,
    );
    expect(
      andWhereClauses.some((clause) => clause.includes('blocked_staff_seat')),
    ).toBe(true);
  });

  it('excludeUserIds (PRD-221) drops a mentioned recipient the same as the author, without affecting others', async () => {
    const {
      service,
      conversationParticipants,
      notifications,
      userIdsForSlugs,
    } = build();
    userIdsForSlugs.mockResolvedValue(
      new Map([
        ['counterpart', 'user-counterpart'],
        ['other-member', 'user-other'],
      ]),
    );
    conversationParticipants.find.mockResolvedValue([
      { userId: 'user-counterpart' },
      { userId: 'user-other' },
    ]);

    // Mirrors `MessagesService.sendMessage`'s 1:1-DM call: mentioning the
    // thread's own counterpart is excluded, but a mention of anyone else in
    // the same fan-out still notifies normally.
    await service.notify(
      '@counterpart @other-member look here',
      'author-1',
      {
        source: 'message',
        conversationId: 'conversation-1',
        messageId: 'message-1',
        excerpt: 'hey are you free',
      },
      ['user-counterpart'],
    );

    const notifiedRecipients =
      notifications.createForRecipients.mock.calls.flatMap((call) => call[0]);
    expect(notifiedRecipients).toEqual(['user-other']);
    expect(notifiedRecipients).not.toContain('user-counterpart');
  });

  it('excludeUserIds defaults to empty — every existing 3-arg call site is unaffected', async () => {
    const { service, notifications, userIdsForSlugs } = build();
    userIdsForSlugs.mockResolvedValue(new Map([['alice', 'user-alice']]));

    await service.notify('hey @alice check this', 'author-1', payloadBase);

    expect(notifications.createForRecipients).toHaveBeenCalledWith(
      ['user-alice'],
      NotificationType.Mention,
      { ...payloadBase, entityKind: 'member', entityRef: 'alice' },
      'author-1',
    );
  });

  it('fails CLOSED on a message mention carrying no conversationId', async () => {
    const { service, notifications, userIdsForSlugs } = build();
    userIdsForSlugs.mockResolvedValue(new Map([['someone', 'user-someone']]));

    // Unlike the community branch, which fails open, an unclassifiable
    // conversation must notify nobody rather than broadcast a DM excerpt.
    await service.notify('@someone', 'author-1', {
      source: 'message',
      excerpt: 'a private thing',
    });

    expect(notifications.createForRecipients).not.toHaveBeenCalled();
  });

  it('does NOT restrict an @-member mention in a PUBLIC community', async () => {
    const { service, communities, members, notifications, userIdsForSlugs } =
      build();
    userIdsForSlugs.mockResolvedValue(
      new Map([
        ['alice', 'user-alice'],
        ['bob', 'user-bob'],
      ]),
    );
    communities.findOne.mockResolvedValue({
      id: 'community-1',
      slug: 'open-space',
      accessTier: AccessTier.Public,
    });

    await service.notify('@alice @bob welcome', 'author-1', {
      source: 'community',
      communitySlug: 'open-space',
      postId: 'post-1',
      excerpt: 'public content',
    });

    const notifiedRecipients =
      notifications.createForRecipients.mock.calls.flatMap((call) => call[0]);
    expect(new Set(notifiedRecipients)).toEqual(
      new Set(['user-alice', 'user-bob']),
    );
    // A public community is never roster-filtered.
    expect(members.find).not.toHaveBeenCalled();
  });

  it('never propagates a thrown resolver error — best-effort only', async () => {
    const { service, communities, notifications } = build();
    communities.find.mockRejectedValue(new Error('db exploded'));

    await expect(
      service.notify(
        'c/explode should not crash the write',
        'author-1',
        payloadBase,
      ),
    ).resolves.toEqual(new Set());

    expect(notifications.createForRecipients).not.toHaveBeenCalled();
  });
});
