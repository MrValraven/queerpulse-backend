import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { communityRefusal } from '../communities/community-refusals';
import { AccessTier } from '../communities/entities/community.entity';
import { MemberLookup } from '../common/member-ref';
import { ForumThread } from './entities/forum-thread.entity';
import { ForumFundingService } from './forum-funding.service';
import {
  ForumPostsService,
  POST_AUTHOR_FILTER_COLUMN_SQL,
} from './forum-posts.service';
import { forumThreadNotHeldByArchiveSql } from './forum-community-closure';
import { POST_MODERATION_SUBJECT } from '../content-moderation/moderation-subject';
import {
  forumThreadLiveSql,
  forumThreadVisibleSql,
} from './forum-threads.service';

const GRINNING_FACE = '\u{1F600}';

// The payment-details rule `reply` and `updatePostBody` apply under a
// fundraiser. `assertAskTextAllowed` is pure, so none of the service's
// repositories are ever reached.
const fundingRules = new ForumFundingService(
  {} as never,
  {} as never,
  {} as never,
  {} as never,
);

/** A high surrogate with no low surrogate after it, or the reverse: what a code-unit slice through a pair leaves behind. */
const hasLoneSurrogate = (text: string): boolean =>
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
    text,
  );

// Minimal fake repositories; only the paths exercised below are stubbed.
function build() {
  const post = {
    id: 'p1',
    threadId: 't1',
    authorId: 'author-1',
    body: 'original',
    voteCount: 0,
    // A reply, not the opening post: only replies move `replyCount`.
    isOp: false,
    createdAt: new Date(),
    editedAt: null as Date | null,
    deletedAt: null as Date | null,
    // Who tombstoned the post (BE-COM-01): null is a live post or a legacy
    // tombstone, which `assertCanRestore` leaves to the author-or-moderator gate.
    deletedById: null as string | null,
  };
  // `updatePostBody` now snapshots + saves inside `posts.manager.transaction`,
  // so the edit row and the mutated post go through the transaction `manager`
  // (not the `edits`/`posts` repos directly). The manager stub runs the
  // callback synchronously and records its writes via `managerSave`.
  const managerSave = jest.fn().mockImplementation((row: unknown) => row);
  // `tombstonePost`/`restorePost` now run inside the same transaction too: the
  // tombstone, the released accepted-answer mark and the thread's `replyCount`
  // describe one fact and commit together (ENG-132).
  const managerUpdate = jest.fn().mockResolvedValue({ affected: 1 });
  const manager = {
    create: jest
      .fn()
      .mockImplementation((_entity: unknown, row: unknown) => row),
    save: managerSave,
    update: managerUpdate,
  };
  const posts = {
    findOne: jest.fn().mockResolvedValue(post),
    save: jest.fn().mockImplementation((savedPost: unknown) => savedPost),
    manager: {
      transaction: jest.fn(
        async (cb: (m: typeof manager) => Promise<unknown>) => cb(manager),
      ),
      // `mapOne` reads the thread's accepted-answer pointer through the
      // entity manager; default to "this thread has no accepted answer".
      findOne: jest.fn().mockResolvedValue(null),
      // `tombstonePost` releases the accepted-answer mark the same way.
      update: jest.fn().mockResolvedValue({ affected: 0 }),
      // `photoRowsByPost` — the batched `forum_post_photo` read every post
      // mapper goes through. Default: no photo rows, so `photos` comes back as
      // whatever the legacy `image` column holds (nothing, here).
      find: jest.fn().mockResolvedValue([]),
    },
  };
  const votes = { findOne: jest.fn().mockResolvedValue(null) };
  const edits = {
    create: jest.fn().mockImplementation((row: unknown) => row),
    save: jest.fn().mockResolvedValue(undefined),
    find: jest.fn().mockResolvedValue([]),
  };
  const profiles = {} as never;
  const notifications = { createForRecipients: jest.fn() };
  const byUserIds = jest
    .spyOn(MemberLookup.prototype, 'byUserIds')
    .mockResolvedValue(new Map());
  const service = new ForumPostsService(
    posts as never,
    votes as never,
    profiles,
    { markActivity: jest.fn(), loadOr404: jest.fn() } as never,
    { excludeHidden: jest.fn() } as never,
    edits as never,
    notifications as never,
    {
      statesForAnyType: jest.fn().mockResolvedValue(new Map()),
    } as never,
    // SOC-13 thread following — stubbed so the reply path can auto-subscribe
    // and fan out without a repository.
    {
      subscribe: jest.fn(),
      subscriberIdsToNotify: jest.fn().mockResolvedValue([]),
    } as never,
    // Funding & Grants: the real payment-details rule (pure, no I/O).
    fundingRules,
  );
  return {
    service,
    post,
    posts,
    edits,
    byUserIds,
    notifications,
    managerSave,
    managerUpdate,
  };
}

const author = {
  userId: 'author-1',
  email: '',
  status: 'active',
  role: 'member',
};
const mod = { userId: 'mod-1', email: '', status: 'active', role: 'moderator' };
const stranger = { userId: 'x', email: '', status: 'active', role: 'member' };

describe('ForumPostsService authorization', () => {
  it('updatePostBody: non-author is forbidden', async () => {
    const { service } = build();
    await expect(
      service.updatePostBody('p1', mod, 'hack'),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('updatePostBody: author snapshots a revision then edits', async () => {
    const { service, managerSave } = build();
    await service.updatePostBody('p1', author, 'new body');
    // Both writes run through the transaction manager: the edit snapshot first,
    // then the mutated post.
    expect(managerSave).toHaveBeenCalledWith(
      expect.objectContaining({
        previousBody: 'original',
        previousTitle: null,
      }),
    );
    expect(managerSave).toHaveBeenCalledWith(
      expect.objectContaining({
        body: 'new body',
        editedAt: expect.any(Date) as unknown,
      }),
    );
  });

  it('updatePostBody: answers the author in an archived community with 409 COMMUNITY_ARCHIVED (ENG-751)', async () => {
    const { service, posts, managerSave } = build();
    posts.manager.findOne
      .mockResolvedValueOnce({
        id: 't1',
        kind: 'discussion',
        communityId: 'community-1',
      })
      .mockResolvedValueOnce({
        id: 'community-1',
        archivedAt: new Date('2026-11-01'),
      });

    const attempt = service.updatePostBody('p1', author, 'new body');

    await expect(attempt).rejects.toBeInstanceOf(ConflictException);
    await expect(attempt).rejects.toMatchObject({
      response: { code: 'COMMUNITY_ARCHIVED' },
    });
    expect(managerSave).not.toHaveBeenCalled();
  });

  it('updatePostBody: lets the author edit in a live community', async () => {
    const { service, posts, managerSave } = build();
    posts.manager.findOne
      .mockResolvedValueOnce({
        id: 't1',
        kind: 'discussion',
        communityId: 'community-1',
      })
      .mockResolvedValueOnce({ id: 'community-1', archivedAt: null });

    await service.updatePostBody('p1', author, 'new body');

    expect(managerSave).toHaveBeenCalledWith(
      expect.objectContaining({ body: 'new body' }),
    );
  });

  it('updatePostBody: editing a deleted post 404s', async () => {
    const { service, post } = build();
    post.deletedAt = new Date();
    await expect(
      service.updatePostBody('p1', author, 'x'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('tombstonePost: moderator may delete another member post', async () => {
    const { service, managerSave } = build();
    await service.tombstonePost('p1', mod);
    expect(managerSave).toHaveBeenCalledWith(
      expect.objectContaining({ deletedAt: expect.any(Date) as unknown }),
    );
  });

  it('tombstonePost: stranger is forbidden', async () => {
    const { service } = build();
    await expect(service.tombstonePost('p1', stranger)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  // ENG-761: an archive freezes deletes too, as the community board does.
  const deleteInCommunity = (
    posts: ReturnType<typeof build>['posts'],
    archivedAt: Date | null,
  ): void => {
    posts.manager.findOne
      .mockResolvedValueOnce({ id: 't1', communityId: 'community-1' })
      .mockResolvedValueOnce({ id: 'community-1', archivedAt });
  };

  it('tombstonePost: refuses the author in an archived community and writes nothing (ENG-761)', async () => {
    const { service, post, posts, managerSave, managerUpdate } = build();
    deleteInCommunity(posts, new Date('2026-11-01'));

    const attempt = service.tombstonePost('p1', author);

    await expect(attempt).rejects.toBeInstanceOf(ConflictException);
    await expect(attempt).rejects.toMatchObject({
      response: { code: 'COMMUNITY_ARCHIVED' },
    });
    expect(managerSave).not.toHaveBeenCalled();
    expect(managerUpdate).not.toHaveBeenCalled();
    expect(posts.manager.transaction).not.toHaveBeenCalled();
    expect(post.deletedAt).toBeNull();
  });

  it('tombstonePost: refuses a moderator in an archived community the same way (ENG-761)', async () => {
    const { service, post, posts, managerSave } = build();
    deleteInCommunity(posts, new Date('2026-11-01'));

    await expect(service.tombstonePost('p1', mod)).rejects.toMatchObject({
      response: { code: 'COMMUNITY_ARCHIVED' },
    });
    expect(managerSave).not.toHaveBeenCalled();
    expect(post.deletedAt).toBeNull();
  });

  it('tombstonePost: lets the author delete their reply in a live community', async () => {
    const { service, posts, managerSave } = build();
    deleteInCommunity(posts, null);

    await service.tombstonePost('p1', author);

    expect(managerSave).toHaveBeenCalledWith(
      expect.objectContaining({
        deletedAt: expect.any(Date) as unknown,
        deletedById: author.userId,
      }),
    );
  });

  it('tombstonePost: lets a moderator delete a reply in a live community', async () => {
    const { service, posts, managerSave } = build();
    deleteInCommunity(posts, null);

    await service.tombstonePost('p1', mod);

    expect(managerSave).toHaveBeenCalledWith(
      expect.objectContaining({ deletedById: mod.userId }),
    );
  });

  it('tombstonePost: lets the author delete a reply in a thread in no community', async () => {
    const { service, posts, managerSave } = build();
    posts.manager.findOne.mockResolvedValueOnce({
      id: 't1',
      communityId: null,
    });

    await service.tombstonePost('p1', author);

    expect(managerSave).toHaveBeenCalledWith(
      expect.objectContaining({ deletedAt: expect.any(Date) as unknown }),
    );
  });

  it('tombstonePost: answers 404 when the thread community row is gone', async () => {
    const { service, post, posts, managerSave } = build();
    posts.manager.findOne
      .mockResolvedValueOnce({ id: 't1', communityId: 'community-1' })
      .mockResolvedValueOnce(null);

    await expect(service.tombstonePost('p1', author)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(managerSave).not.toHaveBeenCalled();
    expect(post.deletedAt).toBeNull();
  });

  it('restorePost: clears the tombstone for staff', async () => {
    const { service, post, managerSave } = build();
    post.deletedAt = new Date();
    await service.restorePost('p1', mod);
    expect(managerSave).toHaveBeenCalledWith(
      expect.objectContaining({ deletedAt: null }),
    );
  });

  it('restorePost: the author cannot undo a moderator takedown (BE-COM-01)', async () => {
    const { service, post, managerSave } = build();
    post.deletedAt = new Date();
    post.deletedById = mod.userId;
    await expect(service.restorePost('p1', author)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(managerSave).not.toHaveBeenCalled();
  });

  // ENG-759: a restored reply changes what readers of an archived community
  // see, so it meets the same frozen write side as a reply and a body edit.
  const restoreInCommunity = (
    posts: ReturnType<typeof build>['posts'],
    archivedAt: Date | null,
  ): void => {
    posts.manager.findOne
      .mockResolvedValueOnce({ id: 't1', communityId: 'community-1' })
      .mockResolvedValueOnce({ id: 'community-1', archivedAt });
  };

  it('restorePost: refuses the author in an archived community (ENG-759)', async () => {
    const { service, post, posts, managerSave, managerUpdate } = build();
    post.deletedAt = new Date();
    post.deletedById = author.userId;
    restoreInCommunity(posts, new Date('2026-11-01'));

    const attempt = service.restorePost('p1', author);

    await expect(attempt).rejects.toBeInstanceOf(ConflictException);
    await expect(attempt).rejects.toMatchObject({
      response: { code: 'COMMUNITY_ARCHIVED' },
    });
    expect(managerSave).not.toHaveBeenCalled();
    expect(managerUpdate).not.toHaveBeenCalled();
    expect(post.deletedAt).not.toBeNull();
  });

  it('restorePost: refuses a moderator in an archived community too, as a reply does (ENG-759)', async () => {
    const { service, post, posts, managerSave } = build();
    post.deletedAt = new Date();
    post.deletedById = mod.userId;
    restoreInCommunity(posts, new Date('2026-11-01'));

    await expect(service.restorePost('p1', mod)).rejects.toMatchObject({
      response: { code: 'COMMUNITY_ARCHIVED' },
    });
    expect(managerSave).not.toHaveBeenCalled();
  });

  it('restorePost: lets the author restore their own reply in a live community', async () => {
    const { service, post, posts, managerSave } = build();
    post.deletedAt = new Date();
    post.deletedById = author.userId;
    restoreInCommunity(posts, null);

    await service.restorePost('p1', author);

    expect(managerSave).toHaveBeenCalledWith(
      expect.objectContaining({ deletedAt: null, deletedById: null }),
    );
  });

  it('restorePost: answers 404 when the thread community row is gone', async () => {
    const { service, post, posts, managerSave } = build();
    post.deletedAt = new Date();
    post.deletedById = author.userId;
    posts.manager.findOne
      .mockResolvedValueOnce({ id: 't1', communityId: 'community-1' })
      .mockResolvedValueOnce(null);

    await expect(service.restorePost('p1', author)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(managerSave).not.toHaveBeenCalled();
  });
});

// --- ENG-132: a tombstoned reply stops being counted -------------------------
// `replyCount` was only ever incremented (by `markActivity` on each new reply),
// so a thread whose three replies had all been withdrawn went on advertising
// "3 replies" on /forum and in the reply bar while opening it showed three
// tombstones.
describe('ForumPostsService reply count on delete/restore', () => {
  const replyCountUpdate = (
    managerUpdate: jest.Mock,
  ): [unknown, unknown, Record<string, unknown>] | undefined =>
    (
      managerUpdate.mock.calls as Array<
        [unknown, unknown, Record<string, unknown>]
      >
    ).find((call) => 'replyCount' in call[2]);

  it('decrements the thread reply count when a reply is tombstoned', async () => {
    const { service, managerUpdate } = build();

    await service.tombstonePost('p1', author);

    const call = replyCountUpdate(managerUpdate);
    expect(call).toBeDefined();
    expect(call?.[1]).toEqual({ id: 't1' });
    // Clamped, never a bare `- 1`: the counter is denormalized and has drifted
    // before, and "-1 replies" is worse than a stale count.
    expect(String((call?.[2].replyCount as () => string)())).toContain(
      'GREATEST',
    );
  });

  it('increments it again when the reply is restored', async () => {
    const { service, post, managerUpdate } = build();
    post.deletedAt = new Date();
    // The author's own delete, so the author may restore it.
    post.deletedById = author.userId;

    await service.restorePost('p1', author);

    const call = replyCountUpdate(managerUpdate);
    expect(String((call?.[2].replyCount as () => string)())).toBe(
      '"reply_count" + 1',
    );
  });

  it('leaves the count alone when the tombstoned post is the OPENING post', async () => {
    const { service, post, managerUpdate } = build();
    // Withdrawing a whole thread tombstones its OP (`deleteThread`), and the OP
    // has never been counted as a reply — decrementing there would corrupt the
    // count of the thread being withdrawn.
    post.isOp = true;

    await service.tombstonePost('p1', author);

    expect(replyCountUpdate(managerUpdate)).toBeUndefined();
  });

  it('tombstone and count move inside ONE transaction', async () => {
    const { service, posts } = build();

    await service.tombstonePost('p1', author);

    expect(posts.manager.transaction).toHaveBeenCalledTimes(1);
  });
});

// `vote()` runs entirely on the transaction `manager` (findOne / insert
// builder / increment / decrement / delete / update), so this harness stubs a
// manager whose `increment`/`decrement` mutate the shared `post` object — the
// re-read inside `vote()` then reflects the toggled count, exactly like the DB.
function buildVote(options: {
  isOp: boolean;
  voteCount: number;
  // ENG-133 overrides — every one of these used to be unchecked at this
  // endpoint, so each has a test below proving it now refuses.
  authorId?: string;
  deletedAt?: Date | null;
  isBlocked?: boolean;
  moderation?: { hidden: boolean; removed: boolean };
  threadVisible?: boolean;
  // ENG-751: the thread's community and when it was archived. Omitted, the
  // thread belongs to no community and no archive lookup runs.
  communityId?: string;
  communityArchivedAt?: Date | null;
}) {
  const post = {
    id: 'p1',
    threadId: 't1',
    authorId: options.authorId ?? 'author-1',
    body: 'op',
    voteCount: options.voteCount,
    isOp: options.isOp,
    createdAt: new Date(),
    editedAt: null as Date | null,
    deletedAt: options.deletedAt ?? (null as Date | null),
  };
  // Chainable stub for `.insert().into().values().orIgnore().execute()`; a
  // single `raw` row means "this call did the insert", so `vote()` increments.
  const insertBuilder = {
    insert: jest.fn().mockReturnThis(),
    into: jest.fn().mockReturnThis(),
    values: jest.fn().mockReturnThis(),
    orIgnore: jest.fn().mockReturnThis(),
    execute: jest.fn().mockResolvedValue({ raw: [{ id: 'v1' }] }),
  };
  const threadUpdate = jest.fn().mockResolvedValue({ affected: 1 });
  const manager = {
    findOne: jest.fn().mockResolvedValue(post),
    createQueryBuilder: jest.fn().mockReturnValue(insertBuilder),
    increment: jest
      .fn()
      .mockImplementation(
        (_entity: unknown, _where: unknown, _column: string, by: number) => {
          post.voteCount += by;
          return Promise.resolve({ affected: 1 });
        },
      ),
    decrement: jest
      .fn()
      .mockImplementation(
        (_entity: unknown, _where: unknown, _column: string, by: number) => {
          post.voteCount -= by;
          return Promise.resolve({ affected: 1 });
        },
      ),
    delete: jest.fn().mockResolvedValue({ affected: 1 }),
    update: threadUpdate,
  };
  const posts = {
    // `assertCanVote` point-loads the post before the transaction opens.
    findOne: jest.fn().mockResolvedValue(post),
    manager: {
      transaction: jest.fn(
        async (cb: (m: typeof manager) => Promise<unknown>) => cb(manager),
      ),
      // The community row the archive gate reads (ENG-751).
      findOne: jest.fn().mockResolvedValue({
        id: options.communityId ?? null,
        archivedAt: options.communityArchivedAt ?? null,
      }),
    },
  };
  // The thread-visibility gate: `loadByIdOr404` throws exactly as it does for a
  // withdrawn thread, a blocked thread author or a Private community's thread
  // read by somebody off the roster.
  const loadByIdOr404 = jest.fn(() =>
    options.threadVisible === false
      ? Promise.reject(new NotFoundException('Thread not found'))
      : Promise.resolve({ id: 't1', communityId: options.communityId ?? null }),
  );
  const isBlockedEitherWay = jest
    .fn()
    .mockResolvedValue(options.isBlocked ?? false);
  const statesForAnyType = jest
    .fn()
    .mockResolvedValue(
      options.moderation
        ? new Map([['p1', options.moderation]])
        : new Map<string, unknown>(),
    );
  const service = new ForumPostsService(
    posts as never,
    {} as never, // votes repo — unused by vote() (it deletes via the manager)
    {} as never, // profiles
    { markActivity: jest.fn(), loadOr404: jest.fn(), loadByIdOr404 } as never,
    { excludeHidden: jest.fn(), isBlockedEitherWay } as never,
    {} as never, // edits
    {} as never, // mentions
    { statesForAnyType } as never,
    {
      subscribe: jest.fn(),
      subscriberIdsToNotify: jest.fn().mockResolvedValue([]),
    } as never, // subscriptions
    // Funding & Grants: the real payment-details rule (pure, no I/O).
    fundingRules,
  );
  return { service, post, posts, threadUpdate, loadByIdOr404 };
}

describe('ForumPostsService vote → op_vote_count denorm', () => {
  it('upvoting the OP mirrors the new count onto the thread', async () => {
    const { service, threadUpdate } = buildVote({ isOp: true, voteCount: 0 });
    const result = await service.vote('p1', 'voter-1', 1);
    expect(result).toEqual({ voteCount: 1, myVote: 1 });
    expect(threadUpdate).toHaveBeenCalledWith(
      ForumThread,
      { id: 't1' },
      { opVoteCount: 1 },
    );
  });

  it('upvoting a non-OP reply leaves the thread untouched', async () => {
    const { service, threadUpdate } = buildVote({ isOp: false, voteCount: 0 });
    const result = await service.vote('p1', 'voter-1', 1);
    expect(result).toEqual({ voteCount: 1, myVote: 1 });
    expect(threadUpdate).not.toHaveBeenCalled();
  });

  it('clearing a vote on the OP decrements the mirrored count', async () => {
    const { service, threadUpdate } = buildVote({ isOp: true, voteCount: 1 });
    const result = await service.vote('p1', 'voter-1', 0);
    expect(result).toEqual({ voteCount: 0, myVote: 0 });
    expect(threadUpdate).toHaveBeenCalledWith(
      ForumThread,
      { id: 't1' },
      { opVoteCount: 0 },
    );
  });
});

// --- ENG-133: the vote endpoint had no gates at all --------------------------
// It loaded the post by id and voted. No visibility check, no self-vote guard,
// on the one endpoint that moves a ranking — and `top` is a real ranked sort
// now (PRD-161), so the payoff for abusing it went up.
describe('ForumPostsService.vote authorization', () => {
  it('refuses an author voting on their own post', async () => {
    const { service } = buildVote({
      isOp: true,
      voteCount: 0,
      authorId: 'author-1',
    });

    await expect(service.vote('p1', 'author-1', 1)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('refuses an author CLEARING a self-vote too, so nothing is left to clear', async () => {
    const { service } = buildVote({
      isOp: true,
      voteCount: 1,
      authorId: 'author-1',
    });

    await expect(service.vote('p1', 'author-1', 0)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('refuses a voter a block stands between, in either direction', async () => {
    const { service } = buildVote({
      isOp: true,
      voteCount: 0,
      isBlocked: true,
    });

    await expect(service.vote('p1', 'voter-1', 1)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('refuses a vote in a thread the voter cannot read', async () => {
    // Withdrawn thread, blocked thread author, or a Private community the
    // voter is not on the roster of: all one gate, `loadByIdOr404`.
    const { service, loadByIdOr404 } = buildVote({
      isOp: true,
      voteCount: 0,
      threadVisible: false,
    });

    await expect(service.vote('p1', 'voter-1', 1)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(loadByIdOr404).toHaveBeenCalledWith('t1', 'voter-1');
  });

  it('refuses a vote on a tombstoned post', async () => {
    const { service } = buildVote({
      isOp: false,
      voteCount: 0,
      deletedAt: new Date(),
    });

    await expect(service.vote('p1', 'voter-1', 1)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('refuses a vote on a post under a moderator takedown', async () => {
    const { service } = buildVote({
      isOp: false,
      voteCount: 0,
      moderation: { hidden: true, removed: false },
    });

    await expect(service.vote('p1', 'voter-1', 1)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('still lets an unrelated member vote on a visible post', async () => {
    const { service } = buildVote({ isOp: false, voteCount: 0 });

    await expect(service.vote('p1', 'voter-1', 1)).resolves.toEqual({
      voteCount: 1,
      myVote: 1,
    });
  });

  // ENG-751: an archive freezes scores along with replies.
  it('refuses a vote in an archived community with its reason code', async () => {
    const { service, posts } = buildVote({
      isOp: false,
      voteCount: 0,
      communityId: 'community-1',
      communityArchivedAt: new Date('2026-11-01'),
    });

    const attempt = service.vote('p1', 'voter-1', 1);

    await expect(attempt).rejects.toBeInstanceOf(ConflictException);
    await expect(attempt).rejects.toMatchObject({
      response: { code: 'COMMUNITY_ARCHIVED' },
    });
    expect(posts.manager.transaction).not.toHaveBeenCalled();
  });

  it('refuses clearing a vote in an archived community too', async () => {
    const { service } = buildVote({
      isOp: false,
      voteCount: 1,
      communityId: 'community-1',
      communityArchivedAt: new Date('2026-11-01'),
    });

    await expect(service.vote('p1', 'voter-1', 0)).rejects.toMatchObject({
      response: { code: 'COMMUNITY_ARCHIVED' },
    });
  });

  it('still lets a member vote in a live community', async () => {
    const { service } = buildVote({
      isOp: false,
      voteCount: 0,
      communityId: 'community-1',
    });

    await expect(service.vote('p1', 'voter-1', 1)).resolves.toEqual({
      voteCount: 1,
      myVote: 1,
    });
  });
});

// --- SOC-08: reply bodies as a search type -----------------------------------
// Its own builder: the query-builder path below is untouched by the
// authorization fakes above, and the visibility gates are the whole point of
// these tests.
function buildSearch() {
  const queryBuilder: Record<string, jest.Mock> = {};
  for (const method of [
    'select',
    'addSelect',
    'innerJoin',
    'where',
    'andWhere',
    'orderBy',
    'addOrderBy',
    'limit',
    'offset',
  ]) {
    queryBuilder[method] = jest.fn().mockReturnValue(queryBuilder);
  }
  queryBuilder.getRawMany = jest.fn().mockResolvedValue([]);
  const posts = { createQueryBuilder: jest.fn(() => queryBuilder) };
  const blockFilter = { excludeHidden: jest.fn() };
  const service = new ForumPostsService(
    posts as never,
    {} as never,
    {} as never,
    {} as never,
    blockFilter as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    // Funding & Grants: the real payment-details rule (pure, no I/O).
    fundingRules,
  );
  const andWhereCalls = (): unknown[][] =>
    (queryBuilder.andWhere as jest.Mock<unknown, unknown[]>).mock.calls;
  const predicates = () =>
    andWhereCalls()
      .map((call) => String(call[0]))
      .join('\n');
  return { service, queryBuilder, blockFilter, predicates, andWhereCalls };
}

/**
 * Every tier the platform has, so a per-tier expectation covers the whole
 * enum rather than the three tiers that happen to exist today.
 */
const ALL_ACCESS_TIERS: readonly AccessTier[] = Object.values(AccessTier);

/**
 * The access tiers `searchByText`'s community gate admits for a viewer who is
 * NOT on the community's roster, read straight off the predicate it built.
 *
 * The query builder here is a stub, so a per-tier assertion has to evaluate
 * the one comparison inside the gate that decides tier admission
 * (`"__search_com"."access_tier" <operator> :<bound parameter>`) against the
 * parameter the service bound. That gives each tier its own named expectation
 * and still fails loudly if the comparison ever flips back to `!=`, which
 * would readmit `request` and `invite` to an outsider's search results.
 * Mirrors the helper of the same name in `forum-threads.service.spec.ts` and
 * `feed.service.spec.ts`, which pin the same rule on the other surfaces.
 */
function tiersAdmittedForNonMember(
  predicateSql: string,
  parameters: Record<string, unknown>,
): AccessTier[] {
  const tierTest = /"__search_com"\."access_tier"\s*(=|!=)\s*:(\w+)/.exec(
    predicateSql,
  );
  if (!tierTest) return [];
  const [, operator, parameterName] = tierTest;
  const boundTier = parameters[parameterName ?? ''] as AccessTier | undefined;
  return ALL_ACCESS_TIERS.filter((tier) =>
    operator === '=' ? tier === boundTier : tier !== boundTier,
  );
}

describe('ForumPostsService.searchByText visibility', () => {
  it('drops posts whose author the viewer blocked or muted', async () => {
    const { service, queryBuilder, blockFilter } = buildSearch();

    await service.searchByText('viewer-1', 'gp', 6);

    expect(blockFilter.excludeHidden).toHaveBeenCalledWith(
      queryBuilder,
      'viewer-1',
      POST_AUTHOR_FILTER_COLUMN_SQL,
    );
  });

  it('drops posts inside a thread whose AUTHOR the viewer blocked or muted', async () => {
    const { service, predicates } = buildSearch();

    await service.searchByText('viewer-1', 'gp', 6);

    const sql = predicates();
    expect(sql).toContain('"__thread_author_block"');
    expect(sql).toContain('"__thread_author_mute"');
    expect(sql).toContain('"t"."author_id"');
  });

  // Every tier but `public` closes its community's content to anyone off the
  // roster, and this is the query that used to disagree: it admitted anything
  // that was not `private`, so the header search box handed a non-member of a
  // `request`- or `invite`-tier community that community's thread title, its
  // category and an EXCERPT OF A REPLY BODY, while the forum's own box
  // (`ForumThreadsService.applyCommunityAccessFilter`) already hid the thread.
  describe('community access by tier', () => {
    const communityGate = async (): Promise<{
      sql: string;
      parameters: Record<string, unknown>;
    }> => {
      const { service, andWhereCalls } = buildSearch();
      await service.searchByText('viewer-1', 'gp', 6);
      const gateCall = andWhereCalls().find((call) =>
        String(call[0]).includes('__search_com'),
      );
      expect(gateCall).toBeDefined();
      return {
        sql: String(gateCall?.[0]),
        parameters: (gateCall?.[1] ?? {}) as Record<string, unknown>,
      };
    };

    it('gates the search on "is public", binding the public tier', async () => {
      const { sql, parameters } = await communityGate();

      expect(sql).toContain('"__search_com"."access_tier" = :searchPublicTier');
      expect(sql).not.toContain('!=');
      expect(parameters).toEqual({ searchPublicTier: AccessTier.Public });
    });

    const gatedTierCases: ReadonlyArray<[string, AccessTier]> = [
      ['request', AccessTier.Request],
      ['invite', AccessTier.Invite],
      // Unchanged behaviour, pinned so a future rewrite of the tier test
      // cannot quietly reopen the tier that was closed all along.
      ['private', AccessTier.Private],
    ];

    it.each(gatedTierCases)(
      'never surfaces a %s-tier community reply to a non-member',
      async (_tierName: string, tier: AccessTier) => {
        const { sql, parameters } = await communityGate();

        expect(tiersAdmittedForNonMember(sql, parameters)).not.toContain(tier);
      },
    );

    it('still surfaces a public-tier community reply to a non-member', async () => {
      // The positive path, so over-refusal cannot pass silently: a gate that
      // admitted nothing would satisfy every case above.
      const { sql, parameters } = await communityGate();

      expect(tiersAdmittedForNonMember(sql, parameters)).toEqual([
        AccessTier.Public,
      ]);
    });

    it('still surfaces a gated community reply to a viewer on its roster', async () => {
      const { sql } = await communityGate();

      expect(sql).toMatch(
        /OR EXISTS \(\s*SELECT 1 FROM "community_members" "__search_mem"\s*WHERE "__search_mem"\."community_id" = "t"\."community_id"\s*AND "__search_mem"\."user_id" = :searchViewerId/,
      );
    });

    // A leftover space membership row a cascade missed must not resurface a
    // space's reply through search: `ownRosterRowCountsSql` is ANDed onto the
    // same roster EXISTS above, mirroring
    // `ForumThreadsService.applyCommunityAccessFilter`.
    it('ANDs the parent-row condition onto the roster EXISTS, so a leftover space membership row grants nothing', async () => {
      const { sql } = await communityGate();

      expect(sql).toMatch(
        /"__search_mem"\."user_id" = :searchViewerId\s*AND EXISTS \(\s*SELECT 1 FROM "communities" "own_c"\s*WHERE "own_c"\."id" = "t"\."community_id"/,
      );
      expect(sql).toContain('"own_c"."parent_id" IS NULL');
    });

    // The inherited role every space's parent staff carries: an owner,
    // co-owner or mod of the parent reaches the space's replies through
    // search with no roster row of their own in the space.
    it('ORs in the parent-staff arm, so a parent owner/co-owner/mod reaches a space reply with no space roster row', async () => {
      const { sql } = await communityGate();

      expect(sql).toMatch(
        /OR EXISTS \(\s*SELECT 1 FROM "communities" "staff_sc"\s*JOIN "community_members" "staff_pm"\s*ON "staff_pm"\."community_id" = "staff_sc"\."parent_id"\s*WHERE "staff_sc"\."id" = "t"\."community_id"\s*AND "staff_pm"\."user_id" = :searchViewerId/,
      );
      expect(sql).toContain(
        "\"staff_pm\".\"role\" IN ('owner', 'co_owner', 'mod')",
      );
    });

    it('leaves flat/global threads (community_id IS NULL) searchable by everyone', async () => {
      const { sql } = await communityGate();

      expect(sql).toContain('"t"."community_id" IS NULL');
    });

    it("ANDs the community's own closures on, cross-posted threads included (SEC-166, ENG-745)", async () => {
      const { service, andWhereCalls } = buildSearch();
      await service.searchByText('viewer-1', 'gp', 6);

      const closureCall = andWhereCalls().find((call) =>
        String(call[0]).includes('closure_c'),
      );
      expect(closureCall).toBeDefined();
      const sql = String(closureCall?.[0]);
      expect(sql).toMatch(
        /"t"\."community_id" IS NULL\s*OR EXISTS \(\s*SELECT 1 FROM "communities" "closure_c"\s*WHERE "closure_c"\."id" = "t"\."community_id"/,
      );
      expect(sql).not.toContain('cross_posted');
      expect(sql).toContain('"closure_c"."archived_at" IS NULL');
      expect(sql).toContain('"closure_cm"."subject_id" = "closure_c"."slug"');
      expect(sql).toContain('"closure_mem"."user_id" = :searchViewerId');
      expect(closureCall?.[1]).toEqual({ searchViewerId: 'viewer-1' });
    });

    // PRD-407: a cross-posted thread is readable by the whole forum, so its
    // replies are searchable by everyone too, whatever the community's tier.
    it('post search admits replies in a cross-posted thread', async () => {
      const { sql } = await communityGate();

      expect(sql).toMatch(
        /"t"\."community_id" IS NULL\s*OR "t"\."cross_posted" = true\s*OR EXISTS/,
      );
    });

    it("never opens the public-tier arm for a space's reply to a non-member", async () => {
      // A space's own public tier alone must not admit its reply here. Only
      // the roster branch (tested above) or the space's PARENT being public
      // does, mirroring `ForumThreadsService.applyCommunityAccessFilter` and
      // `FeedService`'s equivalent arm.
      const { sql } = await communityGate();

      expect(sql).toMatch(
        /"__search_com"\."access_tier" = :searchPublicTier\s*AND "__search_com"\."parent_id" IS NULL/,
      );
    });
  });

  it('never surfaces a tombstoned post body', async () => {
    const { service, predicates } = buildSearch();

    await service.searchByText('viewer-1', 'gp', 6);

    expect(predicates()).toContain('p.deletedAt IS NULL');
  });

  // I1: a thread's opening post exists from the moment the thread is created,
  // so the thread's own read gate is what keeps a scheduled, pending-review or
  // rejected thread's title and body out of the header search box.
  it('post search drops the text of a scheduled, pending or rejected thread', async () => {
    const { service, andWhereCalls } = buildSearch();

    await service.searchByText('viewer-1', 'gp', 6);

    const gateSql = andWhereCalls()
      .map((call) => String(call[0]))
      .find((sql) => sql.includes('published_at'));
    expect(gateSql).toBe(forumThreadLiveSql('"t"'));
    expect(gateSql).toContain(forumThreadVisibleSql('"t"'));
    expect(gateSql).toContain('"t".published_at <= now()');
    expect(gateSql).toContain(
      `("t".review_state IS NULL OR "t".review_state = 'approved')`,
    );
  });

  // ENG-765: a scheduled thread its community's archive holds stays out of
  // the header search box too, as it stays off the forum list.
  it('post search drops the text of a thread its community archive holds', async () => {
    const { service, predicates } = buildSearch();

    await service.searchByText('viewer-1', 'gp', 6);

    expect(predicates()).toContain(forumThreadNotHeldByArchiveSql('"t"'));
  });

  it('drops both hidden AND removed moderation subjects, under either taxonomy code', async () => {
    const { service, predicates, andWhereCalls } = buildSearch();

    await service.searchByText('viewer-1', 'gp', 6);

    const sql = predicates();
    // A read path keeps a removed post as a visible `[removed]` tombstone.
    // Search must not: surfacing it means surfacing the text a moderator took
    // down.
    expect(sql).toContain('"__search_moderation"."hidden_at" IS NOT NULL');
    expect(sql).toContain('"__search_moderation"."removed_at" IS NOT NULL');
    const moderationCall = andWhereCalls().find((call) =>
      String(call[0]).includes('__search_moderation'),
    );
    expect(moderationCall?.[1]).toEqual({
      searchModerationSubjectTypes: ['post', 'reply'],
    });
  });

  it('spells the search takedown gate through the post moderation subject', async () => {
    const { service, andWhereCalls } = buildSearch();

    await service.searchByText('viewer-1', 'gp', 6);

    const expected = POST_MODERATION_SUBJECT.whereNotTakenDown('p', {
      parameterName: 'searchModerationSubjectTypes',
      innerAlias: '__search_moderation',
    });
    const moderationCall = andWhereCalls().find((call) =>
      String(call[0]).includes('__search_moderation'),
    );
    expect(moderationCall?.[0]).toBe(expected.sql);
    expect(expected.sql).toContain(
      '"__search_moderation"."subject_id" = "p"."id"::text',
    );
  });

  it('matches accent-folded full text and ranks by relevance', async () => {
    const { service, queryBuilder } = buildSearch();

    await service.searchByText('viewer-1', 'sao', 6);

    const [predicate, parameters] = (queryBuilder.where as jest.Mock).mock
      .calls[0] as [string, Record<string, string>];
    expect(predicate).toContain('websearch_to_tsquery');
    expect(predicate).toContain('translate(lower(');
    expect(parameters.searchTerm).toBe('sao');
    expect(queryBuilder.addSelect).toHaveBeenCalledWith(
      expect.stringContaining('ts_rank'),
      'search_rank',
    );
    expect(queryBuilder.orderBy).toHaveBeenCalledWith('search_rank', 'DESC');
  });

  it('pages with a flat limit/offset', async () => {
    const { service, queryBuilder } = buildSearch();

    await service.searchByText('viewer-1', 'gp', 11, 20);

    expect(queryBuilder.limit).toHaveBeenCalledWith(11);
    expect(queryBuilder.offset).toHaveBeenCalledWith(20);
  });

  it('returns the matching part of the reply, keyed to its thread', async () => {
    const { service, queryBuilder } = buildSearch();
    const body = `${'x'.repeat(400)} the GP at the health centre was wonderful ${'y'.repeat(400)}`;
    (queryBuilder.getRawMany as jest.Mock).mockResolvedValue([
      {
        threadSlug: 'gp-lisbon',
        threadTitle: 'Trans-friendly GP in Lisbon?',
        threadCategory: 'health',
        postBody: body,
      },
    ]);

    const rows = await service.searchByText('viewer-1', 'health centre', 6);

    expect(rows).toHaveLength(1);
    expect(rows[0]?.threadSlug).toBe('gp-lisbon');
    expect(rows[0]?.threadTitle).toBe('Trans-friendly GP in Lisbon?');
    expect(rows[0]?.excerpt).toContain('health centre');
    expect(rows[0]?.excerpt.length).toBeLessThanOrEqual(162);
  });

  it('centres the excerpt on an accented match found by the folded query', async () => {
    const { service, queryBuilder } = buildSearch();
    const body = `${'x'.repeat(400)} fui ao centro de saúde em São Bento ${'y'.repeat(400)}`;
    (queryBuilder.getRawMany as jest.Mock).mockResolvedValue([
      {
        threadSlug: 'sao-bento',
        threadTitle: 'Clinicas',
        threadCategory: 'health',
        postBody: body,
      },
    ]);

    const rows = await service.searchByText('viewer-1', 'Sao Bento', 6);

    expect(rows[0]?.excerpt).toContain('São Bento');
  });

  it('keeps an emoji at the head-fallback excerpt boundary whole', async () => {
    const { service, queryBuilder } = buildSearch();
    // No literal or folded match for `term` exists, so `matchIndex < 0` and
    // `buildSearchExcerpt` takes its head-of-body fallback branch. The emoji
    // sits exactly on the 160-character cut.
    const body = 'a'.repeat(159) + GRINNING_FACE + ' unrelated tail text';
    (queryBuilder.getRawMany as jest.Mock).mockResolvedValue([
      {
        threadSlug: 'general',
        threadTitle: 'General chat',
        threadCategory: 'general',
        postBody: body,
      },
    ]);

    const rows = await service.searchByText('viewer-1', 'zzz-no-match', 6);

    expect(rows[0]?.excerpt).toBe(`${'a'.repeat(159)}${GRINNING_FACE}…`);
  });

  it('keeps an emoji at the match-centred window edge whole', async () => {
    const { service, queryBuilder } = buildSearch();
    const term = 'findme';
    // The match sits at code-unit index 200, so the window's raw end
    // (`start + SEARCH_EXCERPT_LENGTH`, before any surrogate widening) lands
    // at index 307. The emoji's high surrogate is placed at index 306, its
    // low surrogate at 307, exactly straddling that raw cut.
    const beforeEmoji = `${'x'.repeat(200)}${term}${'x'.repeat(100)}`;
    const body = `${beforeEmoji}${GRINNING_FACE}${'y'.repeat(200)}`;
    (queryBuilder.getRawMany as jest.Mock).mockResolvedValue([
      {
        threadSlug: 'general',
        threadTitle: 'General chat',
        threadCategory: 'general',
        postBody: body,
      },
    ]);

    const rows = await service.searchByText('viewer-1', term, 6);

    const excerpt = rows[0]?.excerpt ?? '';
    expect(excerpt).toContain(GRINNING_FACE);
    expect(hasLoneSurrogate(excerpt)).toBe(false);
  });
});

// --- C5 / ENG-130 + C6 / PRD-162: what a page of posts actually contains -----
// The thread page took the first post of page one AS the opening post. The
// server drops the OP from that page when its author is muted by the viewer, or
// when a moderator hid it and the viewer is not staff — so the first REPLY slid
// into the OP card and was read as the question, wearing that replier's name,
// edit flags and permissions, while disappearing from the reply list.
function buildListPosts(options: {
  opPost?: Record<string, unknown> | null;
  hiddenAuthorIds?: string[];
  opModeration?: { hidden: boolean; removed: boolean };
  rootRows?: Array<Record<string, unknown>>;
  descendantIds?: string[];
  descendantRows?: Array<Record<string, unknown>>;
  acceptedPostId?: string | null;
  role?: string;
  // ENG-494: null is a thread whose author erased their account.
  threadAuthorId?: string | null;
  // The thread's byline flags (anonymous author masking).
  isAnonymous?: boolean;
  isOfficial?: boolean;
}) {
  const makeRow = (row: Record<string, unknown>): Record<string, unknown> => ({
    id: 'post-1',
    parentPostId: null,
    authorId: 'author-1',
    body: 'text',
    image: null,
    voteCount: 0,
    isOp: false,
    threadId: 't1',
    createdAt: new Date('2026-07-23T10:00:00.000Z'),
    editedAt: null,
    deletedAt: null,
    deletedById: null,
    ...row,
  });

  const opPost =
    options.opPost === null
      ? null
      : makeRow({ id: 'op-1', isOp: true, ...(options.opPost ?? {}) });
  const rootRows = (options.rootRows ?? []).map(makeRow);
  const descendantRows = (options.descendantRows ?? []).map(makeRow);

  // `getMany` answers in call order: the root stream first, then the descendant
  // load. `getOne` answers the accepted-answer hoist.
  const getManyQueue = [rootRows, descendantRows];
  const queryBuilder: Record<string, jest.Mock> = {};
  for (const method of [
    'where',
    'andWhere',
    'orderBy',
    'addOrderBy',
    'take',
    'limit',
    'offset',
  ]) {
    queryBuilder[method] = jest.fn().mockReturnValue(queryBuilder);
  }
  queryBuilder.getMany = jest.fn(() =>
    Promise.resolve(getManyQueue.shift() ?? []),
  );
  queryBuilder.getOne = jest.fn().mockResolvedValue(null);

  const posts = {
    createQueryBuilder: jest.fn(() => queryBuilder),
    findOne: jest.fn().mockResolvedValue(opPost),
    manager: {
      query: jest
        .fn()
        .mockResolvedValue((options.descendantIds ?? []).map((id) => ({ id }))),
      // `photoRowsByPost`, the batched `forum_post_photo` read every post mapper
      // goes through. Default: no photo rows.
      find: jest.fn().mockResolvedValue([]),
    },
  };
  const votes = { find: jest.fn().mockResolvedValue([]) };
  const blockFilter = {
    excludeHidden: jest.fn(),
    hiddenUserIds: jest
      .fn()
      .mockResolvedValue(new Set(options.hiddenAuthorIds ?? [])),
  };
  const contentModeration = {
    statesForAnyType: jest
      .fn()
      .mockResolvedValue(
        options.opModeration && opPost
          ? new Map([[String(opPost.id), options.opModeration]])
          : new Map<string, unknown>(),
      ),
  };
  const loadOr404 = jest.fn().mockResolvedValue({
    id: 't1',
    slug: 'hello',
    acceptedPostId: options.acceptedPostId ?? null,
    isAnonymous: options.isAnonymous ?? false,
    isOfficial: options.isOfficial ?? false,
    ...('threadAuthorId' in options
      ? { authorId: options.threadAuthorId }
      : {}),
  });
  jest.spyOn(MemberLookup.prototype, 'byUserIds').mockResolvedValue(new Map());

  const service = new ForumPostsService(
    posts as never,
    votes as never,
    {} as never,
    { loadOr404, markActivity: jest.fn() } as never,
    blockFilter as never,
    {} as never,
    {} as never,
    contentModeration as never,
    {} as never,
    // Funding & Grants: the real payment-details rule (pure, no I/O).
    fundingRules,
  );
  const viewer = {
    userId: 'viewer-1',
    email: '',
    status: 'active',
    role: options.role ?? 'member',
  };
  return { service, viewer, posts, queryBuilder, blockFilter, loadOr404 };
}

// ENG-744: the post list opens on the same terms as the thread detail, so a
// platform moderator off a gated community's roster reads the replies of a
// thread `ForumThreadsService.getBySlug` lets them open.
describe('ForumPostsService.listPosts community bypass (ENG-744)', () => {
  it('passes the community bypass for a platform moderator', async () => {
    const { service, viewer, loadOr404 } = buildListPosts({
      role: 'moderator',
      rootRows: [],
    });

    await service.listPosts('hello', viewer, undefined, 20);

    expect(loadOr404).toHaveBeenCalledWith(
      'hello',
      'viewer-1',
      expect.objectContaining({ bypassCommunityAccess: true }),
    );
  });

  it('keeps the community gate for a member', async () => {
    const { service, viewer, loadOr404 } = buildListPosts({ rootRows: [] });

    await service.listPosts('hello', viewer, undefined, 20);

    expect(loadOr404).toHaveBeenCalledWith(
      'hello',
      'viewer-1',
      expect.objectContaining({ bypassCommunityAccess: false }),
    );
  });
});

describe('ForumPostsService.listPosts opening post', () => {
  it('leads page one with the OP and reports it available', async () => {
    const { service, viewer } = buildListPosts({
      rootRows: [{ id: 'r1' }],
    });

    const page = await service.listPosts('hello', viewer, undefined, 20);

    expect(page.opAvailable).toBe(true);
    expect(page.data[0]?.id).toBe('op-1');
    expect(page.data[0]?.isOp).toBe(true);
    expect(page.data[1]?.isOp).toBe(false);
  });

  it('reports the OP unavailable when the viewer muted its author, and does not promote a reply into its place', async () => {
    const { service, viewer } = buildListPosts({
      hiddenAuthorIds: ['author-1'],
      rootRows: [{ id: 'r1', authorId: 'someone-else' }],
    });

    const page = await service.listPosts('hello', viewer, undefined, 20);

    expect(page.opAvailable).toBe(false);
    // The first post of the page is a REPLY, and it says so.
    expect(page.data[0]?.id).toBe('r1');
    expect(page.data[0]?.isOp).toBe(false);
  });

  it('reports the OP unavailable to a member when a moderator hid it', async () => {
    const { service, viewer } = buildListPosts({
      opModeration: { hidden: true, removed: false },
      rootRows: [],
    });

    const page = await service.listPosts('hello', viewer, undefined, 20);

    expect(page.opAvailable).toBe(false);
  });

  it('still shows that same OP to a moderator', async () => {
    const { service, viewer } = buildListPosts({
      opModeration: { hidden: true, removed: false },
      role: 'moderator',
      rootRows: [],
    });

    const page = await service.listPosts('hello', viewer, undefined, 20);

    expect(page.opAvailable).toBe(true);
    expect(page.data[0]?.isOp).toBe(true);
  });

  it('keeps a REMOVED opening post available, as a tombstone', async () => {
    // A removed post survives as `[removed]` for everyone; that is a different
    // thing from having no opening post at all.
    const { service, viewer } = buildListPosts({
      opModeration: { hidden: false, removed: true },
      rootRows: [],
    });

    const page = await service.listPosts('hello', viewer, undefined, 20);

    expect(page.opAvailable).toBe(true);
    expect(page.data[0]?.isOp).toBe(true);
    expect(page.data[0]?.body).toBe('');
  });

  it('reports the OP unavailable when the thread carries no opening post at all', async () => {
    const { service, viewer } = buildListPosts({ opPost: null, rootRows: [] });

    const page = await service.listPosts('hello', viewer, undefined, 20);

    expect(page.opAvailable).toBe(false);
  });

  it('a thread whose author was erased still lists and serves its replies', async () => {
    // ENG-494: the author's erasure NULLs `forum_thread.author_id` and
    // cascades their own opening post away, so the thread arrives with no
    // author and no OP. The replies other members wrote are still served.
    const { service, viewer } = buildListPosts({
      threadAuthorId: null,
      opPost: null,
      rootRows: [
        { id: 'r1', authorId: 'replier-1' },
        { id: 'r2', authorId: 'replier-2' },
      ],
    });

    const page = await service.listPosts('hello', viewer, undefined, 20);

    expect(page.opAvailable).toBe(false);
    expect(page.data.map((post) => post.id)).toEqual(['r1', 'r2']);
    expect(page.data.every((post) => !post.isOp)).toBe(true);
  });

  it('does not hoist the OP onto a later page, but still reports availability', async () => {
    const { service, viewer } = buildListPosts({ rootRows: [{ id: 'r1' }] });

    const page = await service.listPosts('hello', viewer, 'cursor-1', 20);

    expect(page.opAvailable).toBe(true);
    expect(page.data.some((post) => post.isOp)).toBe(false);
  });
});

describe('ForumPostsService.listPosts reply tree', () => {
  it('ships each root reply with its whole subtree, so a child never arrives before its parent', async () => {
    const { service, viewer, posts } = buildListPosts({
      rootRows: [{ id: 'r1' }],
      descendantIds: ['c1'],
      descendantRows: [{ id: 'c1', parentPostId: 'r1' }],
    });

    const page = await service.listPosts('hello', viewer, undefined, 20);

    expect(posts.manager.query).toHaveBeenCalledTimes(1);
    expect(page.data.map((post) => post.id)).toEqual(['op-1', 'r1', 'c1']);
  });

  it('treats a reply parented to the OP as a root, never as an unreachable descendant', async () => {
    const { service, viewer, queryBuilder } = buildListPosts({
      rootRows: [{ id: 'r1', parentPostId: 'op-1' }],
    });

    await service.listPosts('hello', viewer, undefined, 20);

    const rootPredicates = (
      queryBuilder.andWhere as jest.Mock<unknown, unknown[]>
    ).mock.calls.map((call) => String(call[0]));
    expect(
      rootPredicates.some((predicate) =>
        predicate.includes('p.parentPostId = :rootOpPostId'),
      ),
    ).toBe(true);
  });

  it('never returns one post twice when the accepted answer is also a descendant', async () => {
    const { service, viewer, queryBuilder } = buildListPosts({
      acceptedPostId: 'c1',
      rootRows: [{ id: 'r1' }],
      descendantIds: ['c1'],
      descendantRows: [{ id: 'c1', parentPostId: 'r1' }],
    });
    (queryBuilder.getOne as jest.Mock).mockResolvedValue({
      id: 'c1',
      parentPostId: 'r1',
      authorId: 'author-1',
      threadId: 't1',
      body: 'answer',
      image: null,
      voteCount: 0,
      isOp: false,
      createdAt: new Date('2026-07-23T10:00:00.000Z'),
      editedAt: null,
      deletedAt: null,
      deletedById: null,
    });

    const page = await service.listPosts('hello', viewer, undefined, 20);

    expect(page.data.filter((post) => post.id === 'c1')).toHaveLength(1);
    // Hoisted: the accepted answer leads the replies, right behind the OP.
    expect(page.data.map((post) => post.id)).toEqual(['op-1', 'c1', 'r1']);
  });
});

// --- ENG-494: replying under a thread whose author was erased ----------------
// `forum_thread.author_id` is `ON DELETE SET NULL`, so a thread outlives its
// author. A reply there has no thread author to notify or to count as already
// notified.
function buildReply(
  threadAuthorId: string | null,
  threadFlags: { isAnonymous?: boolean; isOfficial?: boolean } = {},
) {
  const manager = {
    create: jest
      .fn()
      .mockImplementation((_entity: unknown, row: Record<string, unknown>) => ({
        ...row,
      })),
    save: jest.fn().mockImplementation((row: Record<string, unknown>) =>
      Promise.resolve({
        id: 'reply-1',
        createdAt: new Date('2026-07-23T10:00:00.000Z'),
        editedAt: null,
        deletedAt: null,
        deletedById: null,
        ...row,
      }),
    ),
  };
  const posts = {
    manager: {
      transaction: jest.fn(
        async (callback: (transactionManager: typeof manager) => unknown) =>
          callback(manager),
      ),
    },
  };
  const threadsService = {
    loadOr404: jest.fn().mockResolvedValue({
      id: 't1',
      slug: 'hello',
      authorId: threadAuthorId,
      isLocked: false,
      closesAt: null,
      acceptedPostId: null,
      isAnonymous: threadFlags.isAnonymous ?? false,
      isOfficial: threadFlags.isOfficial ?? false,
    }),
    assertCanReplyInThread: jest.fn().mockResolvedValue(undefined),
    markActivity: jest.fn().mockResolvedValue(undefined),
  };
  const mentions = {
    notify: jest.fn().mockResolvedValue(new Set<string>()),
    notifyThreadReply: jest.fn().mockResolvedValue(undefined),
    notifyParentReply: jest.fn().mockResolvedValue(undefined),
    // The thread's current audience: every candidate, unless a test narrows it.
    forumThreadAudience: jest.fn((_threadSlug: string, userIds: string[]) =>
      Promise.resolve(new Set(userIds)),
    ),
  };
  const subscriptions = {
    subscribe: jest.fn().mockResolvedValue(undefined),
    subscriberIdsToNotify: jest.fn().mockResolvedValue(['follower-1']),
  };
  jest.spyOn(MemberLookup.prototype, 'byUserIds').mockResolvedValue(new Map());

  const service = new ForumPostsService(
    posts as never,
    {} as never,
    {} as never,
    threadsService as never,
    {} as never,
    {} as never,
    mentions as never,
    {} as never,
    subscriptions as never,
    // Funding & Grants: the real payment-details rule (pure, no I/O).
    fundingRules,
  );
  const replier = {
    userId: 'replier-1',
    email: '',
    status: 'active',
    role: 'member',
  };
  return { service, mentions, subscriptions, replier, threadsService, posts };
}

// D1 and D2: the reply gate (`ForumThreadsService.assertCanReplyInThread`,
// pinned in its own spec) answers an archived community with 409
// `COMMUNITY_ARCHIVED` and a frozen one with 403
// `COMMUNITY_UNDER_REVIEW_FROZEN`; `reply` passes either through and writes
// nothing.
describe('ForumPostsService.reply in an archived or frozen community', () => {
  it('answers a reply in an archived community with 409 COMMUNITY_ARCHIVED and writes nothing', async () => {
    const { service, replier, threadsService, posts } = buildReply('author-1');
    threadsService.assertCanReplyInThread.mockRejectedValue(
      communityRefusal('COMMUNITY_ARCHIVED'),
    );

    const attempt = service.reply('hello', replier, 'still here');

    await expect(attempt).rejects.toBeInstanceOf(ConflictException);
    await expect(attempt).rejects.toMatchObject({
      response: { code: 'COMMUNITY_ARCHIVED' },
    });
    expect(posts.manager.transaction).not.toHaveBeenCalled();
  });

  it('refuses a member replying in a frozen community with 403 COMMUNITY_UNDER_REVIEW_FROZEN and writes nothing', async () => {
    const { service, replier, threadsService, posts } = buildReply('author-1');
    threadsService.assertCanReplyInThread.mockRejectedValue(
      communityRefusal('COMMUNITY_UNDER_REVIEW_FROZEN'),
    );

    const attempt = service.reply('hello', replier, 'still here');

    await expect(attempt).rejects.toBeInstanceOf(ForbiddenException);
    await expect(attempt).rejects.toMatchObject({
      response: { code: 'COMMUNITY_UNDER_REVIEW_FROZEN' },
    });
    expect(threadsService.assertCanReplyInThread).toHaveBeenCalledWith(
      expect.objectContaining({ id: 't1' }),
      'replier-1',
    );
    expect(posts.manager.transaction).not.toHaveBeenCalled();
  });
});

describe('ForumPostsService.reply under an erased thread author', () => {
  it('replying to a thread with no author sends no thread-author notification', async () => {
    const { service, mentions, replier } = buildReply(null);

    const response = await service.reply('hello', replier, 'still here');

    expect(response.id).toBe('reply-1');
    // Only the open subscription fan-out reaches anybody: the follower.
    const recipients = (
      mentions.notifyThreadReply.mock.calls as Array<[unknown, ...unknown[]]>
    ).map((call) => call[0]);
    expect(recipients).toEqual(['follower-1']);
    expect(recipients).not.toContain(null);
  });

  it('still notifies a thread author who has an account', async () => {
    const { service, mentions, replier } = buildReply('author-1');

    await service.reply('hello', replier, 'still here');

    const recipients = (
      mentions.notifyThreadReply.mock.calls as Array<[unknown, ...unknown[]]>
    ).map((call) => call[0]);
    expect(recipients).toEqual(['author-1', 'follower-1']);
  });
});

describe('ForumPostsService.reply follower fan-out holds to the thread audience', () => {
  it('notifies only the followers the audience read returns, from one batched read', async () => {
    const { service, mentions, subscriptions, replier } = buildReply(null);
    subscriptions.subscriberIdsToNotify.mockResolvedValue([
      'follower-1',
      'follower-who-left',
      'follower-blocked',
    ]);
    mentions.forumThreadAudience.mockResolvedValue(new Set(['follower-1']));

    await service.reply('hello', replier, 'still here');

    expect(mentions.forumThreadAudience).toHaveBeenCalledTimes(1);
    expect(mentions.forumThreadAudience).toHaveBeenCalledWith('hello', [
      'follower-1',
      'follower-who-left',
      'follower-blocked',
    ]);
    const recipients = (
      mentions.notifyThreadReply.mock.calls as Array<[unknown, ...unknown[]]>
    ).map((call) => call[0]);
    expect(recipients).toEqual(['follower-1']);
    // The audience is already checked, so the per-recipient read is skipped.
    expect(mentions.notifyThreadReply).toHaveBeenCalledWith(
      'follower-1',
      'replier-1',
      expect.objectContaining({ source: 'forum', threadSlug: 'hello' }),
      { isAudienceChecked: true },
    );
  });

  it('leaves the thread author out of the audience read once the targeted notify covered them', async () => {
    const { service, mentions, subscriptions, replier } =
      buildReply('author-1');
    subscriptions.subscriberIdsToNotify.mockResolvedValue([
      'author-1',
      'follower-1',
    ]);

    await service.reply('hello', replier, 'still here');

    expect(mentions.forumThreadAudience).toHaveBeenCalledWith('hello', [
      'follower-1',
    ]);
  });

  it('skips the audience read when no follower is left to notify', async () => {
    const { service, mentions, subscriptions, replier } = buildReply(null);
    subscriptions.subscriberIdsToNotify.mockResolvedValue([]);

    await service.reply('hello', replier, 'still here');

    expect(mentions.forumThreadAudience).not.toHaveBeenCalled();
    expect(mentions.notifyThreadReply).not.toHaveBeenCalled();
  });
});

// SEC-05: a reply the author of an anonymous thread writes inside it wears
// the masked byline, so none of its notifications may carry the actor.
describe('ForumPostsService.reply notifications on an anonymous thread', () => {
  interface NotifyMocks {
    notify: jest.Mock;
    notifyThreadReply: jest.Mock;
  }

  // Every payload the reply handed to the notification paths.
  function payloadsOf(mentions: NotifyMocks): Record<string, unknown>[] {
    const notifyPayloads = (
      mentions.notify.mock.calls as Array<[string, string, object]>
    ).map((call) => call[2] as Record<string, unknown>);
    const threadReplyPayloads = (
      mentions.notifyThreadReply.mock.calls as Array<[string, string, object]>
    ).map((call) => call[2] as Record<string, unknown>);
    return [...notifyPayloads, ...threadReplyPayloads];
  }

  it("leaves the actor off every notification of the author's own reply", async () => {
    const { service, mentions, replier } = buildReply('replier-1', {
      isAnonymous: true,
    });

    await service.reply('hello', replier, 'thanks, that helps @ava');

    const payloads = payloadsOf(mentions);
    expect(payloads.length).toBeGreaterThan(0);
    for (const payload of payloads) {
      expect(payload).not.toHaveProperty('actorId');
      // The flag that keeps the hidden author's blocks and mutes from
      // deciding who hears about the reply.
      expect(payload).toEqual(
        expect.objectContaining({ source: 'forum', isActorMasked: true }),
      );
    }
    // The real replier still rides along for the block and mute gate.
    expect(mentions.notify).toHaveBeenCalledWith(
      'thanks, that helps @ava',
      'replier-1',
      expect.any(Object),
    );
  });

  it('still names another member replying in the anonymous thread', async () => {
    const { service, mentions, replier } = buildReply('author-1', {
      isAnonymous: true,
    });

    await service.reply('hello', replier, 'here is what worked for me');

    for (const payload of payloadsOf(mentions)) {
      expect(payload).toEqual(
        expect.objectContaining({ actorId: 'replier-1' }),
      );
    }
  });

  it('still names the author of an official thread on their own reply', async () => {
    const { service, mentions, replier } = buildReply('replier-1', {
      isAnonymous: true,
      isOfficial: true,
    });

    await service.reply('hello', replier, 'an update');

    for (const payload of payloadsOf(mentions)) {
      expect(payload).toEqual(
        expect.objectContaining({ actorId: 'replier-1' }),
      );
    }
  });
});

// Coordinator ruling (the SEC-02 class): a viewer's block or mute of the
// hidden author of an anonymous thread must not change what they see.
describe('ForumPostsService.listPosts on an anonymous thread', () => {
  it('keeps the OP available to a viewer who muted its hidden author', async () => {
    const { service, viewer, blockFilter } = buildListPosts({
      hiddenAuthorIds: ['author-1'],
      threadAuthorId: 'author-1',
      isAnonymous: true,
    });

    const page = await service.listPosts('hello', viewer, undefined, 20);

    expect(page.opAvailable).toBe(true);
    expect(page.data[0]?.id).toBe('op-1');
    expect(blockFilter.hiddenUserIds).not.toHaveBeenCalled();
    // The reply streams compare against the masked author column.
    expect(blockFilter.excludeHidden).toHaveBeenCalledWith(
      expect.anything(),
      'viewer-1',
      POST_AUTHOR_FILTER_COLUMN_SQL,
    );
  });

  it('still hides the OP of a named thread whose author the viewer muted', async () => {
    const { service, viewer } = buildListPosts({
      hiddenAuthorIds: ['author-1'],
      threadAuthorId: 'author-1',
      isAnonymous: false,
    });

    const page = await service.listPosts('hello', viewer, undefined, 20);

    expect(page.opAvailable).toBe(false);
  });

  it('keeps the OP available to a moderator who muted its hidden author', async () => {
    const { service, viewer, blockFilter } = buildListPosts({
      hiddenAuthorIds: ['author-1'],
      threadAuthorId: 'author-1',
      isAnonymous: true,
      role: 'moderator',
    });

    const page = await service.listPosts('hello', viewer, undefined, 20);

    // The same anonymous rule as the reply streams, for every viewer.
    expect(page.opAvailable).toBe(true);
    expect(blockFilter.hiddenUserIds).not.toHaveBeenCalled();
  });
});

describe('the masked author filter column', () => {
  it('passes only the hidden author of an anonymous, non-official thread', () => {
    expect(POST_AUTHOR_FILTER_COLUMN_SQL).toContain(
      '"masked_thread"."is_anonymous"',
    );
    expect(POST_AUTHOR_FILTER_COLUMN_SQL).toContain(
      'NOT "masked_thread"."is_official"',
    );
    expect(POST_AUTHOR_FILTER_COLUMN_SQL).toContain(
      '"masked_thread"."author_id" = "p"."author_id"',
    );
  });
});
