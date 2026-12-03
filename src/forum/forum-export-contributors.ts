import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  DataExportContribution,
  ExportContributor,
  isoOrNull,
} from '../account/data-export-contributor';
import { ForumPollOption } from './entities/forum-poll-option.entity';
import { ForumPollVote } from './entities/forum-poll-vote.entity';
import { ForumPoll } from './entities/forum-poll.entity';
import { ForumPostEdit } from './entities/forum-post-edit.entity';
import { ForumPostVote } from './entities/forum-post-vote.entity';
import { ForumPost } from './entities/forum-post.entity';
import { ForumThreadSubscription } from './entities/forum-thread-subscription.entity';
import { ForumThread } from './entities/forum-thread.entity';

/**
 * `forumPosts` -> `forumActivity`: the member's votes on replies and polls,
 * the threads they follow, the earlier versions of their own posts, the
 * threads they co-wrote, and the polls they attached to their own threads
 * (with each option's text and tally).
 *
 * An edit row travels only when the member edited their own post, so a
 * moderator's export never carries the earlier words of somebody else's post.
 * Edits and polls are read through a join on the post or thread author, so
 * no query carries an unbounded list of ids.
 */
@ExportContributor({
  covers: [
    ForumPostVote,
    ForumPollVote,
    ForumThreadSubscription,
    ForumPostEdit,
    ForumThread,
    ForumPoll,
    ForumPollOption,
  ],
})
export class ForumActivityExportContributor implements DataExportContribution {
  readonly category = 'forumPosts';
  readonly archiveKey = 'forumActivity';

  constructor(
    @InjectRepository(ForumPostVote)
    private readonly postVotes: Repository<ForumPostVote>,
    @InjectRepository(ForumPollVote)
    private readonly pollVotes: Repository<ForumPollVote>,
    @InjectRepository(ForumThreadSubscription)
    private readonly subscriptions: Repository<ForumThreadSubscription>,
    @InjectRepository(ForumPostEdit)
    private readonly postEdits: Repository<ForumPostEdit>,
    @InjectRepository(ForumThread)
    private readonly forumThreads: Repository<ForumThread>,
    @InjectRepository(ForumPoll)
    private readonly forumPolls: Repository<ForumPoll>,
    @InjectRepository(ForumPollOption)
    private readonly pollOptions: Repository<ForumPollOption>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const [
      postVotes,
      pollVotes,
      subscriptions,
      edits,
      coAuthored,
      polls,
      options,
    ] = await Promise.all([
      this.postVotes.find({ where: { userId }, order: { createdAt: 'ASC' } }),
      this.pollVotes.find({ where: { userId }, order: { createdAt: 'ASC' } }),
      this.subscriptions.find({
        where: { userId },
        order: { createdAt: 'ASC' },
      }),
      this.postEdits
        .createQueryBuilder('edit')
        .innerJoin(ForumPost, 'post', 'edit.postId = post.id')
        .where('edit.editorId = :userId', { userId })
        .andWhere('post.authorId = :userId', { userId })
        .orderBy('edit.createdAt', 'ASC')
        .getMany(),
      this.forumThreads.find({
        where: { coAuthorId: userId },
        order: { createdAt: 'ASC' },
      }),
      this.forumPolls
        .createQueryBuilder('poll')
        .innerJoin(ForumThread, 'thread', 'poll.threadId = thread.id')
        .where('thread.authorId = :userId', { userId })
        .orderBy('poll.createdAt', 'ASC')
        .getMany(),
      this.pollOptions
        .createQueryBuilder('pollOption')
        .innerJoin(ForumPoll, 'poll', 'pollOption.pollId = poll.id')
        .innerJoin(ForumThread, 'thread', 'poll.threadId = thread.id')
        .where('thread.authorId = :userId', { userId })
        .orderBy('pollOption.position', 'ASC')
        .getMany(),
    ]);
    return [
      ...postVotes.map((vote) => ({
        type: 'postVote' as const,
        postId: vote.postId,
        value: vote.value,
        createdAt: vote.createdAt.toISOString(),
      })),
      ...pollVotes.map((vote) => ({
        type: 'pollVote' as const,
        pollId: vote.pollId,
        optionId: vote.optionId,
        createdAt: vote.createdAt.toISOString(),
      })),
      ...subscriptions.map((subscription) => ({
        type: 'subscription' as const,
        threadId: subscription.threadId,
        isFollowing: subscription.isFollowing,
        lastReadAt: isoOrNull(subscription.lastReadAt),
        createdAt: subscription.createdAt.toISOString(),
      })),
      ...edits.map((edit) => ({
        type: 'edit' as const,
        id: edit.id,
        postId: edit.postId,
        previousTitle: edit.previousTitle,
        previousBody: edit.previousBody,
        editedAt: edit.createdAt.toISOString(),
      })),
      ...coAuthored.map((thread) => ({
        type: 'coAuthoredThread' as const,
        id: thread.id,
        slug: thread.slug,
        title: thread.title,
        forumCategory: thread.category,
        createdAt: thread.createdAt.toISOString(),
      })),
      ...polls.map((poll) => ({
        type: 'poll' as const,
        id: poll.id,
        threadId: poll.threadId,
        allowMultiple: poll.allowMultiple,
        closesAt: isoOrNull(poll.closesAt),
        options: options
          .filter((option) => option.pollId === poll.id)
          .map((option) => ({
            label: option.label,
            position: option.position,
            voteCount: option.voteCount,
          })),
        createdAt: poll.createdAt.toISOString(),
      })),
    ];
  }
}
