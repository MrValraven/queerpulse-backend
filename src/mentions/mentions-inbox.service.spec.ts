import { FindOperator } from 'typeorm';
import type { FindManyOptions, FindOptionsWhere } from 'typeorm';
import {
  Notification,
  NotificationType,
} from '../notifications/entities/notification.entity';
import { visibleThroughMailboxSeatRules } from '../notifications/notification-mailbox-block';
import { visibleThroughActorBlocks } from '../notifications/notification-actor-block';
import { NOTIFICATION_STATE_CHANGED } from '../notifications/notification.events';
import { CommunityPost } from '../communities/entities/community-post.entity';
import { CommunityPostReply } from '../communities/entities/community-post-reply.entity';
import {
  AccessTier,
  Community,
  CommunityKind,
} from '../communities/entities/community.entity';
import {
  CommunityMember,
  RosterRole,
} from '../communities/entities/community-member.entity';
import { Block } from '../social/entities/block.entity';
import { ContentModeration } from '../content-moderation/entities/content-moderation.entity';
import { ForumPost } from '../forum/entities/forum-post.entity';
import { Message } from '../messaging/entities/message.entity';
import { ConversationParticipant } from '../messaging/entities/conversation-participant.entity';
import { matchedChatMemberKey } from '../messaging/matched-member-key';
import { MentionsInboxService } from './mentions-inbox.service';

const now = new Date('2026-08-05T10:00:00.000Z');
const beforeMention = new Date('2026-08-05T09:00:00.000Z');
const afterMention = new Date('2026-08-05T11:00:00.000Z');

// Payload ids the freshness check looks up must look like uuids.
const POST_ID = '11111111-1111-4111-8111-111111111111';
const REPLY_ID = '22222222-2222-4222-8222-222222222222';
const MESSAGE_ID = '33333333-3333-4333-8333-333333333333';
const THREAD_ID = '44444444-4444-4444-8444-444444444444';

function mentionRow(
  id: string,
  payload: Record<string, unknown> = {},
): Notification {
  return {
    id,
    userId: 'me',
    type: NotificationType.Mention,
    read: false,
    createdAt: now,
    payload,
    bundleKey: null,
    otherActorCount: 0,
  };
}

/**
 * A `communities.find` fake that honours the `slug` or `id` filter the
 * inbox sends: the label read goes by slug, the viewer gate's reads of
 * thread communities and space parents go by id.
 */
function communityTable(rows: Array<Partial<Community>>) {
  return ({
    where,
  }: {
    where: { slug?: FindOperator<string[]>; id?: FindOperator<string[]> };
  }) =>
    Promise.resolve(
      rows.filter((row) =>
        where.slug
          ? where.slug.value.includes(row.slug!)
          : !!where.id && where.id.value.includes(row.id!),
      ),
    );
}

function build() {
  const notifications = {
    find: jest
      .fn<Promise<Notification[]>, [FindManyOptions<Notification>]>()
      .mockResolvedValue([]),
    count: jest
      .fn<Promise<number>, [FindManyOptions<Notification>]>()
      .mockResolvedValue(0),
    // The service reads only `affected` off `update`'s result (to decide
    // whether to announce the change), so the mock resolves just that field.
    update: jest
      .fn<
        Promise<{ affected?: number }>,
        [FindOptionsWhere<Notification>, Partial<Notification>]
      >()
      .mockResolvedValue({ affected: 1 }),
  };
  const eventEmitter = { emit: jest.fn() };
  const profiles = { find: jest.fn().mockResolvedValue([]) };
  const threads = { find: jest.fn().mockResolvedValue([]) };
  const communities = { find: jest.fn().mockResolvedValue([]) };
  // ENG-411: the source repositories the excerpt freshness check reads,
  // reached through the DataSource.
  const forumPosts = { find: jest.fn().mockResolvedValue([]) };
  const communityPosts = { find: jest.fn().mockResolvedValue([]) };
  const communityReplies = { find: jest.fn().mockResolvedValue([]) };
  const messages = { find: jest.fn().mockResolvedValue([]) };
  // Platform moderator takedowns (`hide_content` / `remove_content`), which
  // leave the source row itself untouched.
  const contentModeration = { find: jest.fn().mockResolvedValue([]) };
  // The parents of the spaces on the page, read through the DataSource.
  const parentCommunities = { find: jest.fn().mockResolvedValue([]) };
  // PRD-423: the seats of a matched chat whose excerpt names a member key.
  const conversationParticipants = { find: jest.fn().mockResolvedValue([]) };
  // SEC-171: the viewer's roster rows and the blocks between the viewer and
  // a thread's named author, read by the viewer gate.
  const communityMembers = { find: jest.fn().mockResolvedValue([]) };
  const blocks = { find: jest.fn().mockResolvedValue([]) };
  const repositoryByEntity = new Map<unknown, unknown>([
    [ConversationParticipant, conversationParticipants],
    [CommunityMember, communityMembers],
    [Block, blocks],
    [ForumPost, forumPosts],
    [CommunityPost, communityPosts],
    [CommunityPostReply, communityReplies],
    [Message, messages],
    [ContentModeration, contentModeration],
    [Community, parentCommunities],
  ]);
  const dataSource = {
    getRepository: jest.fn((entity: unknown) => repositoryByEntity.get(entity)),
  };

  const service = new MentionsInboxService(
    notifications as never,
    profiles as never,
    threads as never,
    communities as never,
    dataSource as never,
    eventEmitter as never,
  );
  return {
    service,
    notifications,
    eventEmitter,
    profiles,
    threads,
    communities,
    forumPosts,
    communityPosts,
    communityReplies,
    messages,
    contentModeration,
    parentCommunities,
    conversationParticipants,
    communityMembers,
    blocks,
  };
}

describe('MentionsInboxService', () => {
  describe('list, matched Go together chat excerpts (PRD-423)', () => {
    const CHAT_ID = '55555555-5555-4555-8555-555555555551';

    it('spells a stored member key by first name, leaving the stored payload as it was', async () => {
      const {
        service,
        notifications,
        messages,
        profiles,
        conversationParticipants,
      } = build();
      const beaKey = matchedChatMemberKey(CHAT_ID, 'user-bea');
      const payload = {
        source: 'message',
        conversationId: CHAT_ID,
        messageId: MESSAGE_ID,
        isGoTogetherChat: true,
        excerpt: `@${beaKey} see you at noon`,
      };
      notifications.find.mockResolvedValue([mentionRow('n-matched', payload)]);
      messages.find.mockResolvedValue([
        { id: MESSAGE_ID, deletedAt: null, editedAt: null },
      ]);
      conversationParticipants.find.mockResolvedValue([
        { conversationId: CHAT_ID, userId: 'user-bea' },
      ]);
      profiles.find.mockResolvedValue([
        { userId: 'user-bea', firstName: 'Bea' },
      ]);

      const result = await service.list('me', {});

      expect(result.items[0]!.excerpt).toBe('@Bea see you at noon');
      expect(payload.excerpt).toBe(`@${beaKey} see you at noon`);
    });
  });

  describe('list', () => {
    it('scopes to the caller and to Mention rows, with the canonical page envelope', async () => {
      const { service, notifications } = build();
      notifications.find.mockResolvedValue([mentionRow('n1')]);
      notifications.count.mockResolvedValue(1);

      const result = await service.list('me', { page: 2 });

      // `service.list` always calls `notifications.find` exactly once above.
      const findArgs = notifications.find.mock.calls[0]![0];
      // Task 13g: plus the mailbox block visibility condition on `payload`.
      // PRD-403: plus the actor block condition on `id`.
      expect(findArgs.where).toEqual({
        userId: 'me',
        type: NotificationType.Mention,
        id: expect.any(FindOperator),
        payload: expect.any(FindOperator),
      });
      expect(findArgs.order).toEqual({ createdAt: 'DESC', id: 'DESC' });
      expect(findArgs.skip).toBe(20); // (page 2 - 1) * PAGE_SIZE
      expect(findArgs.take).toBe(20);
      expect(result).toMatchObject({ total: 1, page: 2, pageSize: 20 });
      expect(result.items).toHaveLength(1);
    });

    it('adds the unread predicate only when requested', async () => {
      const { service, notifications } = build();

      await service.list('me', { unread: true });

      expect(notifications.find.mock.calls[0]![0].where).toEqual({
        userId: 'me',
        type: NotificationType.Mention,
        id: expect.any(FindOperator),
        read: false,
        payload: expect.any(FindOperator),
      });
    });

    it('normalises an absent/invalid page to 1', async () => {
      const { service, notifications } = build();

      const result = await service.list('me', {});

      expect(notifications.find.mock.calls[0]![0].skip).toBe(0);
      expect(result.page).toBe(1);
    });

    it('enriches actors/threads/communities in one batched query each', async () => {
      const { service, notifications, profiles, threads, communities } =
        build();
      notifications.find.mockResolvedValue([
        mentionRow('n1', {
          actorId: 'actor-1',
          source: 'forum',
          threadSlug: 'welcome',
        }),
        mentionRow('n2', {
          actorId: 'actor-1', // duplicate actor -> deduped in the IN list
          source: 'community',
          communitySlug: 'pride',
        }),
      ]);
      profiles.find.mockResolvedValue([
        {
          userId: 'actor-1',
          slug: 'ada',
          firstName: 'Ada',
          lastName: 'L',
          avatarUrl: null,
        },
      ]);
      threads.find.mockResolvedValue([
        { slug: 'welcome', title: 'Welcome', reviewState: null },
      ]);
      communities.find.mockResolvedValue([{ slug: 'pride', name: 'Pride' }]);

      const result = await service.list('me', {});

      expect(profiles.find).toHaveBeenCalledTimes(1);
      expect(threads.find).toHaveBeenCalledTimes(1);
      expect(communities.find).toHaveBeenCalledTimes(1);
      expect(result.items[0]!.actor?.slug).toBe('ada');
      expect(result.items[0]!.sourceLabel).toBe('Welcome');
      expect(result.items[1]!.sourceLabel).toBe('Pride');
    });

    it('skips enrichment queries entirely when the page has no such refs', async () => {
      const {
        service,
        notifications,
        profiles,
        threads,
        communities,
        forumPosts,
        communityPosts,
        communityReplies,
        messages,
      } = build();
      notifications.find.mockResolvedValue([mentionRow('n1', {})]);

      await service.list('me', {});

      expect(profiles.find).not.toHaveBeenCalled();
      expect(threads.find).not.toHaveBeenCalled();
      expect(communities.find).not.toHaveBeenCalled();
      expect(forumPosts.find).not.toHaveBeenCalled();
      expect(communityPosts.find).not.toHaveBeenCalled();
      expect(communityReplies.find).not.toHaveBeenCalled();
      expect(messages.find).not.toHaveBeenCalled();
    });

    it('labels a mention from a book club with its kind', async () => {
      const { service, notifications, communities } = build();
      notifications.find.mockResolvedValue([
        mentionRow('n-club', {
          source: 'community',
          communitySlug: 'queer-reads',
        }),
        mentionRow('n-community', {
          source: 'community',
          communitySlug: 'pride',
        }),
      ]);
      communities.find.mockResolvedValue([
        {
          slug: 'queer-reads',
          name: 'Queer Reads',
          kind: CommunityKind.BookClub,
        },
        { slug: 'pride', name: 'Pride', kind: CommunityKind.Community },
      ]);

      const result = await service.list('me', {});

      // One batched read carries both the names and the kinds.
      expect(communities.find).toHaveBeenCalledTimes(1);
      expect(result.items[0]!.communityKind).toBe(CommunityKind.BookClub);
      expect(result.items[0]!.sourceLabel).toBe('Queer Reads');
      expect(result.items[1]!.communityKind).toBe(CommunityKind.Community);
    });

    it('runs no kind lookup for a page with no community', async () => {
      const { service, notifications, communities } = build();
      notifications.find.mockResolvedValue([
        mentionRow('n-forum', { source: 'forum', threadSlug: 'welcome' }),
      ]);

      const result = await service.list('me', {});

      expect(communities.find).not.toHaveBeenCalled();
      expect(result.items[0]!.communityKind).toBeUndefined();
    });

    it('serves the actor avatar only while the actor shows their photo (ENG-412)', async () => {
      const { service, notifications, profiles } = build();
      notifications.find.mockResolvedValue([
        mentionRow('n1', { actorId: 'actor-1' }),
        mentionRow('n2', { actorId: 'actor-2' }),
      ]);
      profiles.find.mockResolvedValue([
        {
          userId: 'actor-1',
          slug: 'ada',
          firstName: 'Ada',
          lastName: 'L',
          avatarUrl: 'https://lh3.googleusercontent.com/a/ada.png',
          photoVisible: true,
        },
        {
          userId: 'actor-2',
          slug: 'bea',
          firstName: 'Bea',
          lastName: 'M',
          avatarUrl: 'https://lh3.googleusercontent.com/a/bea.png',
          photoVisible: false,
        },
      ]);

      const result = await service.list('me', {});

      expect(result.items[0]!.actor?.avatarUrl).toBe(
        'https://lh3.googleusercontent.com/a/ada.png',
      );
      expect(result.items[1]!.actor).toEqual({
        slug: 'bea',
        firstName: 'Bea',
        lastName: 'M',
        avatarUrl: null,
      });
    });

    it('puts the actor block condition on the page and on its total (PRD-403)', async () => {
      const { service, notifications } = build();

      await service.list('me', {});

      const expectedCondition = visibleThroughActorBlocks('me');
      const pageCondition = (
        notifications.find.mock.calls[0]![0].where as {
          id: FindOperator<unknown>;
        }
      ).id;
      const totalCondition = (
        notifications.count.mock.calls[0]![0].where as {
          id: FindOperator<unknown>;
        }
      ).id;
      for (const condition of [pageCondition, totalCondition]) {
        expect(condition.getSql?.('Notification.id')).toBe(
          expectedCondition.getSql?.('Notification.id'),
        );
        expect(condition.objectLiteralParameters).toEqual({
          actorBlockReaderUserId: 'me',
        });
      }
      expect(notifications.update).not.toHaveBeenCalled();
    });
  });

  // ENG-411: the excerpt is frozen into the row at mention time, so every
  // read checks its source and serves it empty once the words are gone or
  // changed.
  describe('excerpt freshness', () => {
    const forumReplyRow = mentionRow('n-forum', {
      source: 'forum',
      threadSlug: 'welcome',
      postId: POST_ID,
      excerpt: 'forum words',
    });
    const readableThread = {
      id: THREAD_ID,
      slug: 'welcome',
      title: 'Welcome',
      reviewState: null,
    };

    it('keeps the excerpt of a live, unedited forum reply', async () => {
      const { service, notifications, threads, forumPosts } = build();
      notifications.find.mockResolvedValue([forumReplyRow]);
      threads.find.mockResolvedValue([readableThread]);
      forumPosts.find.mockResolvedValue([
        {
          id: POST_ID,
          threadId: THREAD_ID,
          isOp: false,
          deletedAt: null,
          editedAt: beforeMention,
        },
      ]);

      const result = await service.list('me', {});

      expect(result.items[0]!.excerpt).toBe('forum words');
    });

    it('drops the excerpt of a forum reply its author deleted or a moderator took down', async () => {
      const { service, notifications, threads, forumPosts } = build();
      notifications.find.mockResolvedValue([forumReplyRow]);
      threads.find.mockResolvedValue([readableThread]);
      forumPosts.find.mockResolvedValue([
        {
          id: POST_ID,
          threadId: THREAD_ID,
          isOp: false,
          deletedAt: afterMention,
          editedAt: null,
        },
      ]);

      const result = await service.list('me', {});

      expect(result.items[0]!.excerpt).toBe('');
    });

    it('drops the excerpt of a forum reply edited after the mention', async () => {
      const { service, notifications, threads, forumPosts } = build();
      notifications.find.mockResolvedValue([forumReplyRow]);
      threads.find.mockResolvedValue([readableThread]);
      forumPosts.find.mockResolvedValue([
        {
          id: POST_ID,
          threadId: THREAD_ID,
          isOp: false,
          deletedAt: null,
          editedAt: afterMention,
        },
      ]);

      const result = await service.list('me', {});

      expect(result.items[0]!.excerpt).toBe('');
    });

    it('drops the excerpt and the title of a withdrawn thread', async () => {
      const { service, notifications, threads, forumPosts } = build();
      notifications.find.mockResolvedValue([forumReplyRow]);
      // The `deletedAt: IsNull()` filter leaves a withdrawn thread out.
      threads.find.mockResolvedValue([]);
      forumPosts.find.mockResolvedValue([
        {
          id: POST_ID,
          threadId: THREAD_ID,
          isOp: false,
          deletedAt: null,
          editedAt: null,
        },
      ]);

      const result = await service.list('me', {});

      expect(result.items[0]!.excerpt).toBe('');
      expect(result.items[0]!.sourceLabel).toBeNull();
    });

    it('drops the excerpt of a thread held back by review', async () => {
      const { service, notifications, threads, forumPosts } = build();
      notifications.find.mockResolvedValue([forumReplyRow]);
      threads.find.mockResolvedValue([
        { ...readableThread, reviewState: 'rejected' },
      ]);
      forumPosts.find.mockResolvedValue([
        {
          id: POST_ID,
          threadId: THREAD_ID,
          isOp: false,
          deletedAt: null,
          editedAt: null,
        },
      ]);

      const result = await service.list('me', {});

      expect(result.items[0]!.excerpt).toBe('');
    });

    it('names a thread only while its review state lets the member read it', async () => {
      const { service, notifications, threads } = build();
      const forumRow = (id: string, threadSlug: string) =>
        mentionRow(id, { source: 'forum', threadSlug, excerpt: 'words' });
      notifications.find.mockResolvedValue([
        forumRow('n-rejected', 'rejected-thread'),
        forumRow('n-pending', 'pending-thread'),
        forumRow('n-approved', 'approved-thread'),
        forumRow('n-never-reviewed', 'welcome'),
      ]);
      // The mention was written while each thread was readable; two of them
      // have since moved to rejected or pending.
      threads.find.mockResolvedValue([
        {
          id: '12121212-1212-4121-8121-121212121212',
          slug: 'rejected-thread',
          title: 'Rejected',
          reviewState: 'rejected',
        },
        {
          id: '13131313-1313-4131-8131-131313131313',
          slug: 'pending-thread',
          title: 'Pending',
          reviewState: 'pending',
        },
        {
          id: '14141414-1414-4141-8141-141414141414',
          slug: 'approved-thread',
          title: 'Approved',
          reviewState: 'approved',
        },
        readableThread,
      ]);

      const result = await service.list('me', {});

      expect(result.items.map((item) => item.sourceLabel)).toEqual([
        null,
        null,
        'Approved',
        'Welcome',
      ]);
    });

    it("checks a new thread's opening post: kept while unedited, dropped once edited", async () => {
      const { service, notifications, threads, forumPosts } = build();
      notifications.find.mockResolvedValue([
        mentionRow('n-live', {
          source: 'forum',
          threadSlug: 'welcome',
          excerpt: 'opening words',
        }),
        mentionRow('n-edited', {
          source: 'forum',
          threadSlug: 'edited-thread',
          excerpt: 'old opening words',
        }),
      ]);
      const editedThreadId = '55555555-5555-4555-8555-555555555555';
      threads.find.mockResolvedValue([
        readableThread,
        {
          id: editedThreadId,
          slug: 'edited-thread',
          title: 'Edited',
          reviewState: 'approved',
        },
      ]);
      forumPosts.find.mockResolvedValue([
        {
          id: 'op-1',
          threadId: THREAD_ID,
          isOp: true,
          deletedAt: null,
          editedAt: null,
        },
        {
          id: 'op-2',
          threadId: editedThreadId,
          isOp: true,
          deletedAt: null,
          editedAt: afterMention,
        },
      ]);

      const result = await service.list('me', {});

      expect(result.items[0]!.excerpt).toBe('opening words');
      expect(result.items[1]!.excerpt).toBe('');
    });

    it('drops the excerpt of a community post a moderator took down', async () => {
      const { service, notifications, communityPosts } = build();
      notifications.find.mockResolvedValue([
        mentionRow('n1', {
          source: 'community',
          communitySlug: 'pride',
          postId: POST_ID,
          excerpt: 'post words',
        }),
      ]);
      communityPosts.find.mockResolvedValue([
        { id: POST_ID, deletedAt: afterMention, editedAt: null },
      ]);

      const result = await service.list('me', {});

      expect(result.items[0]!.excerpt).toBe('');
    });

    it('keeps a live community reply and drops one whose reply or parent post is gone', async () => {
      const { service, notifications, communityPosts, communityReplies } =
        build();
      const deletedParentId = '66666666-6666-4666-8666-666666666666';
      const deletedReplyId = '77777777-7777-4777-8777-777777777777';
      notifications.find.mockResolvedValue([
        mentionRow('n-live', {
          source: 'community',
          communitySlug: 'pride',
          postId: POST_ID,
          replyId: REPLY_ID,
          excerpt: 'reply words',
        }),
        mentionRow('n-parent-gone', {
          source: 'community',
          communitySlug: 'pride',
          postId: deletedParentId,
          replyId: REPLY_ID,
          excerpt: 'reply under a removed post',
        }),
        mentionRow('n-reply-gone', {
          source: 'community',
          communitySlug: 'pride',
          postId: POST_ID,
          replyId: deletedReplyId,
          excerpt: 'deleted reply words',
        }),
      ]);
      communityPosts.find.mockResolvedValue([
        { id: POST_ID, deletedAt: null, editedAt: afterMention },
        { id: deletedParentId, deletedAt: afterMention, editedAt: null },
      ]);
      communityReplies.find.mockResolvedValue([
        { id: REPLY_ID, deletedAt: null, editedAt: null },
        { id: deletedReplyId, deletedAt: afterMention, editedAt: null },
      ]);

      const result = await service.list('me', {});

      // An edit to the parent post leaves the reply's own words intact.
      expect(result.items[0]!.excerpt).toBe('reply words');
      expect(result.items[1]!.excerpt).toBe('');
      expect(result.items[2]!.excerpt).toBe('');
    });

    it('drops the excerpt of a post in an archived community', async () => {
      const { service, notifications, communities, communityPosts } = build();
      notifications.find.mockResolvedValue([
        mentionRow('n1', {
          source: 'community',
          communitySlug: 'pride',
          postId: POST_ID,
          excerpt: 'post words',
        }),
      ]);
      communities.find.mockResolvedValue([
        { slug: 'pride', name: 'Pride', archivedAt: afterMention },
      ]);
      communityPosts.find.mockResolvedValue([
        { id: POST_ID, deletedAt: null, editedAt: null },
      ]);

      const result = await service.list('me', {});

      expect(result.items[0]!.excerpt).toBe('');
    });

    it('keeps a live message, and drops one deleted for everyone or edited', async () => {
      const { service, notifications, messages } = build();
      const deletedMessageId = '88888888-8888-4888-8888-888888888888';
      const editedMessageId = '99999999-9999-4999-8999-999999999999';
      const messageRow = (id: string, messageId: string) =>
        mentionRow(id, {
          source: 'message',
          conversationId: 'c1',
          messageId,
          excerpt: `words of ${id}`,
        });
      notifications.find.mockResolvedValue([
        messageRow('n-live', MESSAGE_ID),
        messageRow('n-deleted', deletedMessageId),
        messageRow('n-edited', editedMessageId),
      ]);
      // A message deleted for everyone carries `deletedAt`, which the
      // `@DeleteDateColumn` keeps out of the lookup, so it never comes back.
      messages.find.mockResolvedValue([
        { id: MESSAGE_ID, deletedAt: null, editedAt: null },
        { id: editedMessageId, deletedAt: null, editedAt: afterMention },
      ]);

      const result = await service.list('me', {});

      expect(result.items.map((item) => item.excerpt)).toEqual([
        'words of n-live',
        '',
        '',
      ]);
    });

    it('drops the excerpt of a forum reply a platform moderator hid, and of a community post one removed', async () => {
      const {
        service,
        notifications,
        threads,
        forumPosts,
        communityPosts,
        contentModeration,
      } = build();
      const removedPostId = '55555555-5555-4555-8555-555555555555';
      notifications.find.mockResolvedValue([
        forumReplyRow,
        mentionRow('n-post', {
          source: 'community',
          communitySlug: 'pride',
          postId: removedPostId,
          excerpt: 'post words',
        }),
      ]);
      threads.find.mockResolvedValue([readableThread]);
      // Both rows are live and unedited: only `content_moderation` knows.
      forumPosts.find.mockResolvedValue([
        {
          id: POST_ID,
          threadId: THREAD_ID,
          isOp: false,
          deletedAt: null,
          editedAt: null,
        },
      ]);
      communityPosts.find.mockResolvedValue([
        { id: removedPostId, deletedAt: null, editedAt: null },
      ]);
      contentModeration.find.mockResolvedValue([
        {
          subjectType: 'reply',
          subjectId: POST_ID,
          hiddenAt: afterMention,
          removedAt: null,
        },
        {
          subjectType: 'post',
          subjectId: removedPostId,
          hiddenAt: afterMention,
          removedAt: afterMention,
        },
      ]);

      const result = await service.list('me', {});

      expect(result.items.map((item) => item.excerpt)).toEqual(['', '']);
    });

    it('drops the excerpt of a community reply whose parent post a platform moderator hid', async () => {
      const {
        service,
        notifications,
        communityPosts,
        communityReplies,
        contentModeration,
      } = build();
      notifications.find.mockResolvedValue([
        mentionRow('n-reply', {
          source: 'community',
          communitySlug: 'pride',
          postId: POST_ID,
          replyId: REPLY_ID,
          excerpt: 'reply words',
        }),
      ]);
      communityPosts.find.mockResolvedValue([
        { id: POST_ID, deletedAt: null, editedAt: null },
      ]);
      communityReplies.find.mockResolvedValue([
        { id: REPLY_ID, deletedAt: null, editedAt: null },
      ]);
      contentModeration.find.mockResolvedValue([
        {
          subjectType: 'post',
          subjectId: POST_ID,
          hiddenAt: afterMention,
          removedAt: null,
        },
      ]);

      const result = await service.list('me', {});

      expect(result.items[0]!.excerpt).toBe('');
    });

    it('drops the excerpt of a message a platform moderator took down, and keeps an untouched one', async () => {
      const { service, notifications, messages, contentModeration } = build();
      const takenDownMessageId = '99999999-9999-4999-8999-999999999999';
      const messageRow = (id: string, messageId: string) =>
        mentionRow(id, {
          source: 'message',
          conversationId: 'c1',
          messageId,
          excerpt: `words of ${id}`,
        });
      notifications.find.mockResolvedValue([
        messageRow('n-live', MESSAGE_ID),
        messageRow('n-taken-down', takenDownMessageId),
      ]);
      messages.find.mockResolvedValue([
        { id: MESSAGE_ID, deletedAt: null, editedAt: null },
        { id: takenDownMessageId, deletedAt: null, editedAt: null },
      ]);
      contentModeration.find.mockResolvedValue([
        {
          subjectType: 'message',
          subjectId: takenDownMessageId,
          hiddenAt: afterMention,
          removedAt: null,
        },
      ]);

      const result = await service.list('me', {});

      expect(result.items.map((item) => item.excerpt)).toEqual([
        'words of n-live',
        '',
      ]);
    });

    it('drops the excerpt of a live post in a community a platform moderator took down, and looks its slug up even when no post resolved', async () => {
      const { service, notifications, communityPosts, contentModeration } =
        build();
      const unresolvedPostId = '55555555-5555-4555-8555-555555555555';
      notifications.find.mockResolvedValue([
        mentionRow('n-live-post', {
          source: 'community',
          communitySlug: 'taken-down',
          postId: POST_ID,
          excerpt: 'post words',
        }),
      ]);
      communityPosts.find.mockResolvedValue([
        { id: POST_ID, deletedAt: null, editedAt: null },
      ]);
      contentModeration.find.mockResolvedValue([
        {
          subjectType: 'community',
          subjectId: 'taken-down',
          hiddenAt: afterMention,
          removedAt: null,
        },
      ]);

      const result = await service.list('me', {});

      expect(result.items[0]!.excerpt).toBe('');

      contentModeration.find.mockClear();
      communityPosts.find.mockResolvedValue([]);
      notifications.find.mockResolvedValue([
        mentionRow('n-unresolved', {
          source: 'community',
          communitySlug: 'pride',
          postId: unresolvedPostId,
          excerpt: 'post words',
        }),
      ]);

      await service.list('me', {});

      const [moderationFindOptions] = contentModeration.find.mock.calls[0] as [
        { where: unknown },
      ];
      expect(moderationFindOptions.where).toEqual([
        { subjectType: 'community', subjectId: expect.any(FindOperator) },
      ]);
    });

    describe('a mention in a space', () => {
      const PARENT_ID = '66666666-6666-4666-8666-666666666666';
      const spaceRow = mentionRow('n-space', {
        source: 'community',
        communitySlug: 'pride-book-club',
        postId: POST_ID,
        excerpt: 'space words',
      });
      const SPACE_ID = '77777777-7777-4777-8777-777777777777';
      const liveSpace = {
        id: SPACE_ID,
        slug: 'pride-book-club',
        name: 'Book club',
        archivedAt: null,
        parentId: PARENT_ID,
      };
      const liveParent = { id: PARENT_ID, slug: 'pride', archivedAt: null };

      // The viewer gate reads the space's parent by id through the same
      // community repository the labels come from, and hands it on to the
      // excerpt check, so `parentCommunities` (the export's own read) stays
      // unread on the inbox path.
      function buildSpacePage(parents: Array<Partial<Community>> = []) {
        const built = build();
        built.notifications.find.mockResolvedValue([spaceRow]);
        built.communities.find.mockImplementation(
          communityTable([liveSpace, ...parents]),
        );
        built.communityPosts.find.mockResolvedValue([
          { id: POST_ID, deletedAt: null, editedAt: null },
        ]);
        return built;
      }

      it('drops the excerpt of a live post while the parent community is taken down, and keeps it once the parent is restored', async () => {
        const { service, contentModeration } = buildSpacePage([liveParent]);
        contentModeration.find.mockResolvedValue([
          {
            subjectType: 'community',
            subjectId: 'pride',
            hiddenAt: afterMention,
            removedAt: null,
          },
        ]);

        const takenDownResult = await service.list('me', {});

        expect(takenDownResult.items[0]!.excerpt).toBe('');
        expect(takenDownResult.items[0]!.sourceLabel).toBeNull();

        // Restoring clears the hide and the removal and keeps the row.
        contentModeration.find.mockResolvedValue([
          {
            subjectType: 'community',
            subjectId: 'pride',
            hiddenAt: null,
            removedAt: null,
          },
        ]);

        const restoredResult = await service.list('me', {});

        expect(restoredResult.items[0]!.excerpt).toBe('space words');
        expect(restoredResult.items[0]!.sourceLabel).toBe('Book club');
      });

      it("reads the parent once by id and puts its slug beside the space's in each takedown lookup", async () => {
        const { service, communities, contentModeration, parentCommunities } =
          buildSpacePage([liveParent]);

        await service.list('me', {});

        // The label read by slug, then the parent by id, and nothing more.
        expect(communities.find).toHaveBeenCalledTimes(2);
        const [parentFindOptions] = communities.find.mock.calls[1] as [
          { where: { id: FindOperator<string[]> } },
        ];
        expect(parentFindOptions.where.id.value).toEqual([PARENT_ID]);
        expect(parentCommunities.find).not.toHaveBeenCalled();

        // The viewer gate's community takedown read, then the excerpt
        // check's one read for every source on the page.
        expect(contentModeration.find).toHaveBeenCalledTimes(2);
        const [gateFindOptions] = contentModeration.find.mock.calls[0] as [
          { where: { subjectType: string; subjectId: FindOperator<string[]> } },
        ];
        expect(gateFindOptions.where.subjectType).toBe('community');
        expect([...gateFindOptions.where.subjectId.value].sort()).toEqual([
          'pride',
          'pride-book-club',
        ]);
        const [moderationFindOptions] = contentModeration.find.mock
          .calls[1] as [
          {
            where: Array<{
              subjectType: unknown;
              subjectId: FindOperator<string[]>;
            }>;
          },
        ];
        const communityArm = moderationFindOptions.where.find(
          (arm) => arm.subjectType === 'community',
        );
        expect([...communityArm!.subjectId.value].sort()).toEqual([
          'pride',
          'pride-book-club',
        ]);
      });

      it('drops the excerpt of a live post whose parent community is archived', async () => {
        const { service } = buildSpacePage([
          { ...liveParent, archivedAt: afterMention },
        ]);

        const result = await service.list('me', {});

        expect(result.items[0]!.excerpt).toBe('');
        expect(result.items[0]!.sourceLabel).toBeNull();
      });

      it('drops the excerpt of a live post whose parent community does not load', async () => {
        const { service } = buildSpacePage();

        const result = await service.list('me', {});

        expect(result.items[0]!.excerpt).toBe('');
        expect(result.items[0]!.sourceLabel).toBeNull();
      });

      it('keeps the excerpt and the name of a live post in a space whose parent is live and standing', async () => {
        const { service } = buildSpacePage([liveParent]);

        const result = await service.list('me', {});

        expect(result.items[0]!.excerpt).toBe('space words');
        expect(result.items[0]!.sourceLabel).toBe('Book club');
      });

      it('reads no parent when the page names no space', async () => {
        const { service, notifications, communities, parentCommunities } =
          build();
        notifications.find.mockResolvedValue([
          mentionRow('n-top-level', {
            source: 'community',
            communitySlug: 'pride',
            postId: POST_ID,
            excerpt: 'post words',
          }),
        ]);
        communities.find.mockResolvedValue([
          { slug: 'pride', name: 'Pride', archivedAt: null, parentId: null },
        ]);

        await service.list('me', {});

        expect(communities.find).toHaveBeenCalledTimes(1);
        expect(parentCommunities.find).not.toHaveBeenCalled();
      });

      it("selects each community's parentId for the label lookup, so a space is known as one", async () => {
        const { service, communities } = buildSpacePage();

        await service.list('me', {});

        const [communityFindOptions] = communities.find.mock.calls[0] as [
          { select: Record<string, boolean> },
        ];
        expect(communityFindOptions.select).toMatchObject({
          slug: true,
          archivedAt: true,
          parentId: true,
        });
      });
    });

    it('reads every takedown for the page in one lookup, and none when no source resolved', async () => {
      const {
        service,
        notifications,
        communityPosts,
        messages,
        contentModeration,
      } = build();
      notifications.find.mockResolvedValue([
        mentionRow('n-post', {
          source: 'community',
          communitySlug: 'pride',
          postId: POST_ID,
          excerpt: 'post words',
        }),
        mentionRow('n-message', {
          source: 'message',
          messageId: MESSAGE_ID,
          excerpt: 'message words',
        }),
      ]);
      communityPosts.find.mockResolvedValue([
        { id: POST_ID, deletedAt: null, editedAt: null },
      ]);
      messages.find.mockResolvedValue([
        { id: MESSAGE_ID, deletedAt: null, editedAt: null },
      ]);

      await service.list('me', {});

      expect(contentModeration.find).toHaveBeenCalledTimes(1);
      const [moderationFindOptions] = contentModeration.find.mock.calls[0] as [
        { where: unknown },
      ];
      expect(moderationFindOptions.where).toEqual([
        {
          subjectType: expect.any(FindOperator),
          subjectId: expect.any(FindOperator),
        },
        { subjectType: 'message', subjectId: expect.any(FindOperator) },
        { subjectType: 'community', subjectId: expect.any(FindOperator) },
      ]);

      contentModeration.find.mockClear();
      notifications.find.mockResolvedValue([
        mentionRow('n-orphan', { excerpt: 'orphaned words' }),
      ]);

      await service.list('me', {});

      expect(contentModeration.find).not.toHaveBeenCalled();
    });

    it('never serves the excerpt of a payload with no resolvable source', async () => {
      const { service, notifications } = build();
      notifications.find.mockResolvedValue([
        mentionRow('n1', { excerpt: 'orphaned words' }),
        mentionRow('n2', {
          source: 'message',
          messageId: 'not-a-uuid',
          excerpt: 'unverifiable words',
        }),
      ]);

      const result = await service.list('me', {});

      expect(result.items.map((item) => item.excerpt)).toEqual(['', '']);
    });

    it('drops the excerpt of a forum mention whose postId is present but malformed', async () => {
      const { service, notifications, threads, forumPosts } = build();
      notifications.find.mockResolvedValue([
        mentionRow('n1', {
          source: 'forum',
          threadSlug: 'welcome',
          postId: 'not-a-uuid',
          excerpt: 'reply words',
        }),
      ]);
      threads.find.mockResolvedValue([readableThread]);
      // A live, unedited opening post: reading the row as a thread mention
      // would have served the reply's words on the strength of this row.
      forumPosts.find.mockResolvedValue([
        {
          id: 'op-1',
          threadId: THREAD_ID,
          isOp: true,
          deletedAt: null,
          editedAt: null,
        },
      ]);

      const result = await service.list('me', {});

      expect(result.items[0]!.excerpt).toBe('');
      expect(forumPosts.find).not.toHaveBeenCalled();
    });

    it('looks each source kind up once per page, however many rows name it', async () => {
      const {
        service,
        notifications,
        threads,
        forumPosts,
        communityPosts,
        communityReplies,
        messages,
      } = build();
      notifications.find.mockResolvedValue([
        forumReplyRow,
        mentionRow('n-thread', { source: 'forum', threadSlug: 'welcome' }),
        mentionRow('n-post', {
          source: 'community',
          communitySlug: 'pride',
          postId: POST_ID,
        }),
        mentionRow('n-reply', {
          source: 'community',
          communitySlug: 'pride',
          postId: POST_ID,
          replyId: REPLY_ID,
        }),
        mentionRow('n-message-1', { source: 'message', messageId: MESSAGE_ID }),
        mentionRow('n-message-2', { source: 'message', messageId: MESSAGE_ID }),
      ]);
      threads.find.mockResolvedValue([readableThread]);

      await service.list('me', {});

      expect(forumPosts.find).toHaveBeenCalledTimes(1);
      expect(communityPosts.find).toHaveBeenCalledTimes(1);
      expect(communityReplies.find).toHaveBeenCalledTimes(1);
      expect(messages.find).toHaveBeenCalledTimes(1);
      const [forumFindOptions] = forumPosts.find.mock.calls[0] as [
        { where: unknown },
      ];
      expect(forumFindOptions.where).toEqual([
        { id: expect.any(FindOperator) },
        { threadId: expect.any(FindOperator), isOp: true },
      ]);
    });
  });

  // SEC-171: a source label resolves only while the member could open the
  // source by its own page today, and a source that fails reads exactly as
  // a gone one: no label, no community kind, an empty excerpt.
  describe('viewer gate on source labels (SEC-171)', () => {
    const AUTHOR_ID = 'author-1';
    const COMMUNITY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const PARENT_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const SPACE_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

    const forumRow = mentionRow('n-forum', {
      source: 'forum',
      threadSlug: 'welcome',
      excerpt: 'thread words',
    });
    const communityRow = mentionRow('n-community', {
      source: 'community',
      communitySlug: 'square',
      postId: POST_ID,
      excerpt: 'post words',
    });

    function gatedThread(fields: Record<string, unknown> = {}) {
      return {
        id: THREAD_ID,
        slug: 'welcome',
        title: 'Welcome',
        reviewState: null,
        communityId: null,
        crossPosted: false,
        authorId: AUTHOR_ID,
        isAnonymous: false,
        isOfficial: false,
        ...fields,
      };
    }

    function square(fields: Partial<Community> = {}): Partial<Community> {
      return {
        id: COMMUNITY_ID,
        slug: 'square',
        name: 'Square',
        kind: CommunityKind.Community,
        accessTier: AccessTier.Public,
        archivedAt: null,
        parentId: null,
        ...fields,
      };
    }

    function viewerSeat(role: RosterRole, communityId = COMMUNITY_ID) {
      return { communityId, role };
    }

    function buildGatePage(page: {
      rows: Notification[];
      threads?: Array<Record<string, unknown>>;
      communities?: Array<Partial<Community>>;
      roster?: Array<{ communityId: string; role: RosterRole }>;
      takenDownSlugs?: string[];
      blockRows?: Array<{ blockerId: string; blockedId: string }>;
    }) {
      const built = build();
      built.notifications.find.mockResolvedValue(page.rows);
      built.threads.find.mockResolvedValue(page.threads ?? []);
      built.communities.find.mockImplementation(
        communityTable(page.communities ?? []),
      );
      built.communityMembers.find.mockResolvedValue(page.roster ?? []);
      built.contentModeration.find.mockResolvedValue(
        (page.takenDownSlugs ?? []).map((slug) => ({
          subjectType: 'community',
          subjectId: slug,
          hiddenAt: afterMention,
          removedAt: null,
        })),
      );
      built.blocks.find.mockResolvedValue(page.blockRows ?? []);
      // The sources themselves are live and unedited, so only the viewer
      // gate can take a label or an excerpt away.
      built.forumPosts.find.mockResolvedValue([
        {
          id: POST_ID,
          threadId: THREAD_ID,
          isOp: true,
          deletedAt: null,
          editedAt: null,
        },
      ]);
      built.communityPosts.find.mockResolvedValue([
        { id: POST_ID, deletedAt: null, editedAt: null },
      ]);
      return built;
    }

    describe('thread titles', () => {
      it('withholds the title and excerpt of a thread in a taken-down community, and keeps them for its own staff', async () => {
        const page = {
          rows: [forumRow],
          threads: [gatedThread({ communityId: COMMUNITY_ID })],
          communities: [square()],
          takenDownSlugs: ['square'],
        };

        const forMember = await buildGatePage({
          ...page,
          roster: [viewerSeat(RosterRole.Member)],
        }).service.list('me', {});
        const forMod = await buildGatePage({
          ...page,
          roster: [viewerSeat(RosterRole.Mod)],
        }).service.list('me', {});

        expect(forMember.items[0]).toMatchObject({
          sourceLabel: null,
          excerpt: '',
        });
        expect(forMod.items[0]).toMatchObject({
          sourceLabel: 'Welcome',
          excerpt: 'thread words',
        });
      });

      it('withholds the title of a thread in an archived community off its roster, and keeps it for a member', async () => {
        const page = {
          rows: [forumRow],
          threads: [gatedThread({ communityId: COMMUNITY_ID })],
          communities: [square({ archivedAt: afterMention })],
        };

        const forOutsider = await buildGatePage(page).service.list('me', {});
        const forMember = await buildGatePage({
          ...page,
          roster: [viewerSeat(RosterRole.Member)],
        }).service.list('me', {});

        expect(forOutsider.items[0]!.sourceLabel).toBeNull();
        expect(forOutsider.items[0]!.excerpt).toBe('');
        expect(forMember.items[0]!.sourceLabel).toBe('Welcome');
      });

      it('withholds the title of a thread in a private community from a member who left it, and keeps it for its roster', async () => {
        const page = {
          rows: [forumRow],
          threads: [gatedThread({ communityId: COMMUNITY_ID })],
          communities: [square({ accessTier: AccessTier.Private })],
        };

        const forOutsider = await buildGatePage(page).service.list('me', {});
        const forMember = await buildGatePage({
          ...page,
          roster: [viewerSeat(RosterRole.Member)],
        }).service.list('me', {});

        expect(forOutsider.items[0]!.sourceLabel).toBeNull();
        expect(forMember.items[0]!.sourceLabel).toBe('Welcome');
      });

      it('withholds the title of a cross-posted thread in a space whose parent was taken down', async () => {
        const { service, communities } = buildGatePage({
          rows: [forumRow],
          threads: [gatedThread({ communityId: SPACE_ID, crossPosted: true })],
          communities: [
            square({ id: SPACE_ID, slug: 'space', parentId: PARENT_ID }),
            square({ id: PARENT_ID, slug: 'parent' }),
          ],
          takenDownSlugs: ['parent'],
        });

        const result = await service.list('me', {});

        expect(result.items[0]!.sourceLabel).toBeNull();
        expect(result.items[0]!.excerpt).toBe('');
        // The thread's community, then its parent, each by id.
        expect(communities.find).toHaveBeenCalledTimes(2);
      });

      it('reads a thread blocked either way with its named author exactly as a withdrawn thread', async () => {
        const blockedByAuthor = await buildGatePage({
          rows: [forumRow],
          threads: [gatedThread()],
          blockRows: [{ blockerId: AUTHOR_ID, blockedId: 'me' }],
        }).service.list('me', {});
        const blockedByViewer = await buildGatePage({
          rows: [forumRow],
          threads: [gatedThread()],
          blockRows: [{ blockerId: 'me', blockedId: AUTHOR_ID }],
        }).service.list('me', {});
        // The `deletedAt: IsNull()` filter leaves a withdrawn thread out.
        const withdrawn = await buildGatePage({
          rows: [forumRow],
          threads: [],
        }).service.list('me', {});

        expect(withdrawn.items[0]).toMatchObject({
          sourceLabel: null,
          excerpt: '',
        });
        expect(blockedByAuthor.items).toEqual(withdrawn.items);
        expect(blockedByViewer.items).toEqual(withdrawn.items);
      });

      it('withholds an official thread from a blocked viewer, since its author stays named underneath', async () => {
        const { service } = buildGatePage({
          rows: [forumRow],
          threads: [gatedThread({ isOfficial: true })],
          blockRows: [{ blockerId: AUTHOR_ID, blockedId: 'me' }],
        });

        const result = await service.list('me', {});

        expect(result.items[0]!.sourceLabel).toBeNull();
      });

      it('keeps an anonymous, non-official thread and an erased author thread, reading no block for them', async () => {
        const anonymous = buildGatePage({
          rows: [forumRow],
          threads: [gatedThread({ isAnonymous: true })],
          blockRows: [{ blockerId: AUTHOR_ID, blockedId: 'me' }],
        });
        const erased = buildGatePage({
          rows: [forumRow],
          threads: [gatedThread({ authorId: null })],
        });

        const anonymousResult = await anonymous.service.list('me', {});
        const erasedResult = await erased.service.list('me', {});

        expect(anonymousResult.items[0]).toMatchObject({
          sourceLabel: 'Welcome',
          excerpt: 'thread words',
        });
        expect(erasedResult.items[0]!.sourceLabel).toBe('Welcome');
        expect(anonymous.blocks.find).not.toHaveBeenCalled();
        expect(erased.blocks.find).not.toHaveBeenCalled();
      });
    });

    describe('community names', () => {
      it('withholds the name, kind and excerpt of a taken-down community, and keeps the name for its own staff', async () => {
        const page = {
          rows: [communityRow],
          communities: [square()],
          takenDownSlugs: ['square'],
        };

        const forOutsider = await buildGatePage(page).service.list('me', {});
        const forMod = await buildGatePage({
          ...page,
          roster: [viewerSeat(RosterRole.Mod)],
        }).service.list('me', {});

        expect(forOutsider.items[0]!.sourceLabel).toBeNull();
        expect(forOutsider.items[0]!.communityKind).toBeUndefined();
        expect(forOutsider.items[0]!.excerpt).toBe('');
        expect(forMod.items[0]!.sourceLabel).toBe('Square');
      });

      it('reads a closed community exactly as one that is gone with its posts', async () => {
        const closed = await buildGatePage({
          rows: [communityRow],
          communities: [square({ archivedAt: afterMention })],
        }).service.list('me', {});
        const gone = buildGatePage({ rows: [communityRow], communities: [] });
        gone.communityPosts.find.mockResolvedValue([]);
        const goneResult = await gone.service.list('me', {});

        expect(closed.items[0]!.sourceLabel).toBeNull();
        expect(closed.items[0]!.communityKind).toBeUndefined();
        expect(closed.items).toEqual(goneResult.items);
      });

      it('withholds the name of an archived community off its roster, and keeps it for a member', async () => {
        const page = {
          rows: [communityRow],
          communities: [square({ archivedAt: afterMention })],
        };

        const forOutsider = await buildGatePage(page).service.list('me', {});
        const forMember = await buildGatePage({
          ...page,
          roster: [viewerSeat(RosterRole.Member)],
        }).service.list('me', {});

        expect(forOutsider.items[0]!.sourceLabel).toBeNull();
        expect(forMember.items[0]!.sourceLabel).toBe('Square');
        expect(forMember.items[0]!.communityKind).toBe(CommunityKind.Community);
      });

      it('withholds the name of a private community off its roster, and keeps a request-tier name, which its gate card shows', async () => {
        const privateOutsider = await buildGatePage({
          rows: [communityRow],
          communities: [square({ accessTier: AccessTier.Private })],
        }).service.list('me', {});
        const privateMember = await buildGatePage({
          rows: [communityRow],
          communities: [square({ accessTier: AccessTier.Private })],
          roster: [viewerSeat(RosterRole.Member)],
        }).service.list('me', {});
        const requestOutsider = await buildGatePage({
          rows: [communityRow],
          communities: [square({ accessTier: AccessTier.Request })],
        }).service.list('me', {});

        expect(privateOutsider.items[0]).toMatchObject({
          sourceLabel: null,
          excerpt: '',
        });
        expect(privateMember.items[0]).toMatchObject({
          sourceLabel: 'Square',
          excerpt: 'post words',
        });
        expect(requestOutsider.items[0]!.sourceLabel).toBe('Square');
      });
    });

    it('still resolves an open thread and an open community, with one batched read per gate lookup', async () => {
      const {
        service,
        communities,
        communityMembers,
        blocks,
        contentModeration,
      } = buildGatePage({
        rows: [forumRow, communityRow],
        threads: [gatedThread({ communityId: COMMUNITY_ID })],
        communities: [square()],
      });

      const result = await service.list('me', {});

      expect(result.items[0]).toMatchObject({
        sourceLabel: 'Welcome',
        excerpt: 'thread words',
      });
      expect(result.items[1]).toMatchObject({
        sourceLabel: 'Square',
        communityKind: CommunityKind.Community,
        excerpt: 'post words',
      });
      // The thread's community is the label community, so no second read.
      expect(communities.find).toHaveBeenCalledTimes(1);
      expect(communityMembers.find).toHaveBeenCalledTimes(1);
      expect(blocks.find).toHaveBeenCalledTimes(1);
      // The gate's community takedown read and the excerpt check's own.
      expect(contentModeration.find).toHaveBeenCalledTimes(2);
    });
  });

  describe('markAllRead', () => {
    it('marks read scoped to Mention only, never other categories', async () => {
      const { service, notifications } = build();

      const result = await service.markAllRead('me');

      const [criteria, patch] = notifications.update.mock.calls[0]!;
      expect(criteria).toMatchObject({
        userId: 'me',
        type: NotificationType.Mention,
        read: false,
      });
      expect(patch).toEqual({ read: true });
      expect(result).toEqual({ ok: true });
    });

    it('composes the same actor block filter list uses, on the id column (PRD-403)', async () => {
      const { service, notifications } = build();

      await service.markAllRead('me');

      const [criteria] = notifications.update.mock.calls[0]!;
      const idCondition = (criteria as { id: FindOperator<unknown> }).id;
      const expectedCondition = visibleThroughActorBlocks('me');
      expect(idCondition).toBeInstanceOf(FindOperator);
      expect(idCondition.getSql?.('id')).toBe(expectedCondition.getSql?.('id'));
      expect(idCondition.objectLiteralParameters).toEqual(
        expectedCondition.objectLiteralParameters,
      );
    });

    // CW-22: without this filter, a mention a mailbox block currently hides
    // from `list` still got marked read here, so lifting the block later
    // resurfaced a row the member never actually saw, already marked read.
    it('composes the same mailbox block visibility filter list uses, on the payload column', async () => {
      const { service, notifications } = build();

      await service.markAllRead('me');

      const [criteria] = notifications.update.mock.calls[0]!;
      const payloadCondition = (criteria as { payload: FindOperator<unknown> })
        .payload;
      const expectedCondition = visibleThroughMailboxSeatRules('me');
      expect(payloadCondition).toBeInstanceOf(FindOperator);
      expect(payloadCondition.getSql?.('Notification.payload')).toBe(
        expectedCondition.getSql?.('Notification.payload'),
      );
      expect(payloadCondition.objectLiteralParameters).toEqual(
        expectedCondition.objectLiteralParameters,
      );
    });

    // The chat gateway relays this as `notification:changed`, so the
    // member's other tabs and devices refetch their bell.
    it('announces the change when mentions were marked read', async () => {
      const { service, eventEmitter } = build();

      await service.markAllRead('me');

      expect(eventEmitter.emit).toHaveBeenCalledWith(
        NOTIFICATION_STATE_CHANGED,
        { userId: 'me' },
      );
    });

    it('stays silent when there was nothing unread', async () => {
      const { service, notifications, eventEmitter } = build();
      notifications.update.mockResolvedValue({ affected: 0 });

      await service.markAllRead('me');

      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });
  });
});
