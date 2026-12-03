import { Repository } from 'typeorm';
import { ForumActivityExportContributor } from './forum-export-contributors';

const MEMBER_ID = 'user-1';

/** A repository stub exposing only the given finder methods. */
function repositoryWith<Entity extends object>(
  methods: Partial<
    Record<'find' | 'findOne' | 'createQueryBuilder', jest.Mock>
  >,
): Repository<Entity> {
  return methods as unknown as Repository<Entity>;
}

/** What one repository stub was asked: its finder `where` options in call
 *  order, and every `where`/`andWhere` of the query builders it handed out. */
interface RepositoryLog {
  finderWheres: unknown[];
  builderConditions: string[];
  builderParameters: unknown[];
}

const BUILDER_CHAIN_METHODS = [
  'innerJoin',
  'leftJoin',
  'where',
  'andWhere',
  'orderBy',
  'addSelect',
] as const;

/**
 * A repository that holds nothing for anyone and logs how it was queried.
 * `find` resolves `[]`, `findOne` resolves null, and a query builder's
 * `getMany`/`getOne` resolve `[]`/null, unless `builderRows` says otherwise.
 */
function recordingRepository<Entity extends object>(
  log: RepositoryLog = {
    finderWheres: [],
    builderConditions: [],
    builderParameters: [],
  },
  builderRows: unknown[] = [],
): Repository<Entity> {
  const createQueryBuilder = jest.fn(() => {
    const builder: Record<string, jest.Mock> = {
      getMany: jest.fn().mockResolvedValue(builderRows),
      getOne: jest.fn().mockResolvedValue(builderRows[0] ?? null),
    };
    for (const method of BUILDER_CHAIN_METHODS) {
      builder[method] = jest.fn((...args: unknown[]) => {
        if (method === 'where' || method === 'andWhere') {
          log.builderConditions.push(String(args[0]));
          log.builderParameters.push(args[1]);
        }
        return builder;
      });
    }
    return builder;
  });
  return repositoryWith<Entity>({
    find: jest.fn((options: { where?: unknown }) => {
      log.finderWheres.push(options.where);
      return Promise.resolve([]);
    }),
    findOne: jest.fn((options: { where?: unknown }) => {
      log.finderWheres.push(options.where);
      return Promise.resolve(null);
    }),
    createQueryBuilder,
  });
}

/** A repository that holds nothing for anyone. */
function emptyRepository<Entity extends object>(): Repository<Entity> {
  return recordingRepository<Entity>();
}

describe('ForumActivityExportContributor', () => {
  it("lists each poll on the member's threads with its options in order", async () => {
    const pollLog: RepositoryLog = {
      finderWheres: [],
      builderConditions: [],
      builderParameters: [],
    };
    const contributor = new ForumActivityExportContributor(
      emptyRepository(),
      emptyRepository(),
      emptyRepository(),
      emptyRepository(),
      emptyRepository(),
      recordingRepository(pollLog, [
        {
          id: 'poll-1',
          threadId: 'thread-1',
          allowMultiple: false,
          closesAt: null,
          createdAt: new Date('2026-02-01T00:00:00.000Z'),
        },
      ]),
      recordingRepository(undefined, [
        { pollId: 'poll-1', label: 'Saturday', position: 0, voteCount: 4 },
        { pollId: 'poll-1', label: 'Sunday', position: 1, voteCount: 2 },
        { pollId: 'poll-2', label: 'Elsewhere', position: 0, voteCount: 9 },
      ]),
    );

    const result = await contributor.buildContribution(MEMBER_ID);

    expect(pollLog.builderConditions).toEqual(['thread.authorId = :userId']);
    expect(result).toEqual([
      {
        type: 'poll',
        id: 'poll-1',
        threadId: 'thread-1',
        allowMultiple: false,
        closesAt: null,
        options: [
          { label: 'Saturday', position: 0, voteCount: 4 },
          { label: 'Sunday', position: 1, voteCount: 2 },
        ],
        createdAt: '2026-02-01T00:00:00.000Z',
      },
    ]);
  });
});
