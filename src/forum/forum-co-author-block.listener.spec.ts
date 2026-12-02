// Failures are asserted on what reaches Sentry, so the SDK is a spy.
jest.mock('@sentry/node', () => ({ captureException: jest.fn() }));

import { Logger } from '@nestjs/common';
import * as Sentry from '@sentry/node';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { ForumThread } from './entities/forum-thread.entity';
import { ForumCoAuthorBlockListener } from './forum-co-author-block.listener';

/**
 * PRD-408. A block drops the co-author credit between the pair in both
 * directions. Each direction is its own UPDATE with a single where object: the
 * app runs TypeORM with `invalidWhereValuesBehavior`, which throws on an array
 * criteria, so a combined call would clear nothing.
 */
describe('ForumCoAuthorBlockListener', () => {
  let listener: ForumCoAuthorBlockListener;
  let threads: { update: jest.Mock };
  let errorSpy: jest.SpyInstance;

  beforeEach(async () => {
    (Sentry.captureException as jest.Mock).mockReset();
    threads = { update: jest.fn().mockResolvedValue({ affected: 1 }) };
    errorSpy = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);

    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        ForumCoAuthorBlockListener,
        { provide: getRepositoryToken(ForumThread), useValue: threads },
      ],
    }).compile();

    listener = moduleRef.get(ForumCoAuthorBlockListener);
  });

  afterEach(() => {
    errorSpy.mockRestore();
  });

  it('clears the credit in each direction with one single-object update apiece', async () => {
    await listener.handleMemberBlocked({
      blockerId: 'author-1',
      blockedId: 'bea-1',
    });

    expect(threads.update).toHaveBeenCalledTimes(4);
    expect(threads.update).toHaveBeenNthCalledWith(
      1,
      { authorId: 'author-1', coAuthorId: 'bea-1', isAnonymous: false },
      { coAuthorId: null },
    );
    expect(threads.update).toHaveBeenNthCalledWith(
      2,
      { authorId: 'author-1', coAuthorId: 'bea-1', isOfficial: true },
      { coAuthorId: null },
    );
    expect(threads.update).toHaveBeenNthCalledWith(
      3,
      { authorId: 'bea-1', coAuthorId: 'author-1', isAnonymous: false },
      { coAuthorId: null },
    );
    expect(threads.update).toHaveBeenNthCalledWith(
      4,
      { authorId: 'bea-1', coAuthorId: 'author-1', isOfficial: true },
      { coAuthorId: null },
    );
    for (const [criteria] of threads.update.mock.calls as [unknown][]) {
      expect(Array.isArray(criteria)).toBe(false);
    }
  });

  it('clears the credit when the co-author is the one who blocks', async () => {
    await listener.handleMemberBlocked({
      blockerId: 'bea-1',
      blockedId: 'author-1',
    });

    expect(threads.update).toHaveBeenCalledWith(
      { authorId: 'author-1', coAuthorId: 'bea-1', isAnonymous: false },
      { coAuthorId: null },
    );
  });

  it('leaves the credit on an anonymous, non-official thread', async () => {
    await listener.handleMemberBlocked({
      blockerId: 'bea-1',
      blockedId: 'author-1',
    });

    // Every update is scoped to a named thread or an official one, so no
    // criteria can match a thread that is anonymous and not official.
    expect(threads.update).toHaveBeenCalled();
    for (const [criteria] of threads.update.mock.calls as [
      Record<string, unknown>,
    ][]) {
      const isScopedAwayFromHiddenAuthor =
        criteria.isAnonymous === false || criteria.isOfficial === true;
      expect(isScopedAwayFromHiddenAuthor).toBe(true);
    }
  });

  it('reports a failed direction and still runs the other one', async () => {
    const failure = new Error('connection reset');
    threads.update.mockRejectedValueOnce(failure);

    await expect(
      listener.handleMemberBlocked({
        blockerId: 'author-1',
        blockedId: 'bea-1',
      }),
    ).resolves.toBeUndefined();

    // The failed direction stops at its first update; the other runs both.
    expect(threads.update).toHaveBeenCalledTimes(3);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringMatching(
        /^forum-co-author-on-member-blocked failed: .*connection reset/,
      ),
    );
    expect(Sentry.captureException).toHaveBeenCalledWith(failure, {
      tags: { background_job: 'forum-co-author-on-member-blocked' },
    });
  });

  it('ignores a self-block', async () => {
    await listener.handleMemberBlocked({
      blockerId: 'bea-1',
      blockedId: 'bea-1',
    });

    expect(threads.update).not.toHaveBeenCalled();
  });
});
